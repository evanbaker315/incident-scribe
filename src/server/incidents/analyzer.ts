import { ZodError } from "zod";
import type {
    ActionItem,
    AnalysisStatus,
    Situation,
    TimelineEntry,
    Utterance,
} from "../../shared/domain";
import { isoNow, type TimerHandle } from "../lib/clock";
import {
    LlmError,
    type AnalysisProposal,
    type AnalyzeInput,
    type CallInfo,
    type LlmProvider,
} from "../llm/provider";
import { inSpokenOrder } from "./chronology";
import { AnalysisProposalSchema, describeRejection, guardProposal } from "./guards";
import type { RebuiltRecord, WorkflowDeps } from "./ports";
import { reduceAnalysis } from "./reducer";

/**
 * Turns new utterances into timeline entries, action items and a situation
 * summary.
 *
 * Batching: a model call per utterance would be slow, costly and short on
 * context, so utterances are collected until the call has been quiet for
 * `quietMs`, or `maxWaitMs` after the first pending utterance at the latest,
 * whichever comes first. All timing goes through the incident's Scheduler so
 * replay batches exactly the same way every run.
 *
 * At most one model call is in flight per incident. Utterances that arrive
 * meanwhile wait for the next batch.
 *
 * Failure: a failed call is retried once straight away. If that fails too the
 * error is recorded, the cursor stays where it was (so the next batch includes
 * the same utterances), and another attempt is scheduled after
 * `retryDelayMs`. During that back-off new utterances do not trigger extra
 * calls; a persistent failure such as a revoked key would otherwise be retried
 * every few seconds for the rest of the call.
 *
 * Rebuild (after transcript recovery, see reconcile.ts): lines recovered from
 * Recall's stored transcript were said earlier than lines already analyzed.
 * Analyzing them as the newest batch could let a claim the call later
 * disproved overwrite the correction. Instead, rebuildAfter() pauses live
 * analysis, waits for the batch in flight, and re-analyzes the whole
 * transcript in speech order into a fresh record, which replaces the current
 * one only if nothing changed meanwhile. Each rebuild bumps the incident's
 * analysis epoch; a live batch that started before it is discarded instead of
 * committed. Live batches never analyze recovered lines themselves.
 */

export interface AnalyzerOptions {
    quietMs: number;
    maxWaitMs: number;
    retryDelayMs: number;
    /** Maximum new utterances per call. */
    batchSize: number;
    /** Already-analyzed utterances sent along for context. */
    contextSize: number;
    /** Maximum rejection notes added to the activity list per batch. */
    maxRejectionNotes: number;
}

export const DEFAULT_ANALYZER_OPTIONS: AnalyzerOptions = {
    quietMs: 4_000,
    maxWaitMs: 12_000,
    retryDelayMs: 30_000,
    batchSize: 30,
    contextSize: 20,
    maxRejectionNotes: 5,
};

/** "discarded": a rebuild started while the batch was running, so its result was dropped. */
type BatchOutcome = "empty" | "committed" | "failed" | "discarded";

interface IncidentAnalysisState {
    /** Scheduler time of the first utterance not yet picked up by a batch. */
    firstPendingAt: number | null;
    debounce: TimerHandle | null;
    /** Set while backing off after a failure. */
    retry: TimerHandle | null;
    inFlight: Promise<BatchOutcome> | null;
    /** Incremented when a rebuild starts; a batch from an older epoch may not commit. */
    epoch: number;
    /** True while a rebuild runs: no live batches start. */
    paused: boolean;
}

export type RebuildOutcome =
    | { status: "rebuilt"; analysis: AnalysisStatus }
    | { status: "skipped" | "failed"; reason: string };

export class Analyzer {
    private readonly options: AnalyzerOptions;
    private readonly states = new Map<string, IncidentAnalysisState>();

    constructor(
        private readonly deps: WorkflowDeps,
        options: Partial<AnalyzerOptions> = {},
    ) {
        this.options = { ...DEFAULT_ANALYZER_OPTIONS, ...options };
    }

    /**
     * Hook: a finalized utterance was stored. Returns immediately; the model
     * call happens later on a scheduler timer. The utterance itself is not
     * needed because the batch is read from the store by cursor.
     */
    utteranceAdded(incidentId: string): void {
        const runtime = this.deps.runtimes.get(incidentId);
        if (!runtime.llm) {
            // Transcript-only mode: no model, so nothing to schedule.
            return;
        }
        const state = this.state(incidentId);
        if (state.firstPendingAt === null) {
            state.firstPendingAt = runtime.scheduler.now();
        }
        if (state.paused || state.inFlight || state.retry) {
            // The running batch, the pending retry, or the end of a rebuild will pick these up.
            return;
        }
        this.scheduleDebounced(incidentId);
    }

    /**
     * Flushes pending work now and waits until every stored utterance has
     * been analyzed, or until `timeoutMs` of scheduler time passes, or until a
     * batch fails. `drained: false` tells the finalizer the record may be
     * missing the end of the call.
     *
     * In transcript-only mode nothing is analyzed, so this reports whether the
     * cursor already covers everything (normally it does not).
     */
    async drain(
        incidentId: string,
        timeoutMs: number,
    ): Promise<{ drained: boolean; analysis: AnalysisStatus }> {
        const { store } = this.deps;
        const runtime = this.deps.runtimes.get(incidentId);
        const result = (drained: boolean) => ({
            drained,
            analysis: store.getAnalysisStatus(incidentId),
        });
        const caughtUp = () => {
            const status = store.getAnalysisStatus(incidentId);
            return status.cursorSeq >= status.lastSeq;
        };
        if (!runtime.llm) {
            return result(caughtUp());
        }

        let timedOut = false;
        let handle: TimerHandle | null = null;
        const timeout = new Promise<"timeout">((resolve) => {
            handle = runtime.scheduler.setTimer(timeoutMs, () => {
                timedOut = true;
                resolve("timeout");
            });
        });

        try {
            while (!timedOut) {
                const state = this.state(incidentId);
                if (state.inFlight) {
                    await Promise.race([state.inFlight, timeout]);
                    continue;
                }
                if (caughtUp()) {
                    return result(true);
                }
                const outcome = await Promise.race([this.runBatch(incidentId), timeout]);
                if (outcome === "failed" || outcome === "empty") {
                    // "empty" while not caught up would mean the store and the
                    // cursor disagree; stop rather than spin.
                    return result(caughtUp());
                }
            }
            return result(caughtUp());
        } finally {
            if (handle) {
                runtime.scheduler.clearTimer(handle);
            }
        }
    }

    /** The analysis revision the record is at; postmortems record which one they used. */
    analysisRevision(incidentId: string): number {
        return this.deps.store.getAnalysisStatus(incidentId).revision;
    }

    /** True while a model call for this incident is running. */
    isBusy(incidentId: string): boolean {
        return this.states.get(incidentId)?.inFlight != null;
    }

    /** True while backing off after a failed batch; the retry timer will run the next one. */
    isRetryPending(incidentId: string): boolean {
        return this.states.get(incidentId)?.retry != null;
    }

    /** Cancels timers for an incident that is deleted or finished. */
    dispose(incidentId: string): void {
        const state = this.states.get(incidentId);
        if (!state) {
            return;
        }
        const { scheduler } = this.deps.runtimes.get(incidentId);
        if (state.debounce) scheduler.clearTimer(state.debounce);
        if (state.retry) scheduler.clearTimer(state.retry);
        this.states.delete(incidentId);
    }

    // -----------------------------------------------------------------------

    /**
     * Runs `change` (inserting recovered utterances) with live analysis paused
     * and the batch in flight finished, then rebuilds the record from the
     * whole transcript in speech order and swaps it in. The swap only happens
     * if the transcript head and analysis revision are what the rebuild
     * started from; otherwise it is retried once, then reported as failed.
     * Live analysis resumes afterwards in every case.
     */
    async rebuildAfter(
        incidentId: string,
        change: () => void | Promise<void>,
    ): Promise<RebuildOutcome> {
        const { store } = this.deps;
        const runtime = this.deps.runtimes.get(incidentId);
        const state = this.state(incidentId);
        state.paused = true;
        state.epoch++;
        if (state.debounce) runtime.scheduler.clearTimer(state.debounce);
        if (state.retry) runtime.scheduler.clearTimer(state.retry);
        state.debounce = null;
        state.retry = null;
        try {
            // A batch already talking to the model finishes, then sees the new
            // epoch and discards its result.
            if (state.inFlight) await state.inFlight;
            await change();

            const llm = runtime.llm;
            if (!llm) {
                return {
                    status: "skipped",
                    reason: "No model is configured (transcript-only mode).",
                };
            }
            if (!store.replaceAnalysis) {
                return { status: "failed", reason: "This store cannot swap in a rebuilt record." };
            }
            for (let attempt = 1; attempt <= 2; attempt++) {
                const status = store.getAnalysisStatus(incidentId);
                const head = {
                    lastSeq: status.lastSeq,
                    utteranceCount: store.listUtterances(incidentId).length,
                    revision: status.revision,
                };
                const rebuilt = await this.analyzeInSpokenOrder(incidentId, llm);
                if (!store.getIncident(incidentId)) {
                    return { status: "failed", reason: "The incident was deleted." };
                }
                const before = {
                    timeline: store.listTimeline(incidentId),
                    actions: store.listActions(incidentId),
                    situation: store.getSituation(incidentId),
                };
                const updated = store.replaceAnalysis(incidentId, rebuilt, head);
                if (updated) {
                    this.publishRebuilt(incidentId, updated);
                    this.deps.hooks?.recordUpdated(incidentId, {
                        rebuilt: true,
                        before,
                        timeline: rebuilt.timeline,
                        actions: rebuilt.actions,
                        situation: rebuilt.situation,
                    });
                    return { status: "rebuilt", analysis: updated };
                }
            }
            return {
                status: "failed",
                reason: "The transcript or the record changed while the rebuild ran, twice.",
            };
        } catch (error) {
            return { status: "failed", reason: describeError(error) };
        } finally {
            state.paused = false;
            this.resumeAfterRebuild(incidentId, state);
        }
    }

    // -----------------------------------------------------------------------

    private state(incidentId: string): IncidentAnalysisState {
        let state = this.states.get(incidentId);
        if (!state) {
            state = {
                firstPendingAt: null,
                debounce: null,
                retry: null,
                inFlight: null,
                epoch: 0,
                paused: false,
            };
            this.states.set(incidentId, state);
        }
        return state;
    }

    private scheduleDebounced(incidentId: string, immediately = false): void {
        const state = this.state(incidentId);
        const { scheduler } = this.deps.runtimes.get(incidentId);
        if (state.debounce) {
            scheduler.clearTimer(state.debounce);
        }
        const now = scheduler.now();
        const first = state.firstPendingAt ?? now;
        const delay = immediately
            ? 0
            : Math.max(0, Math.min(this.options.quietMs, first + this.options.maxWaitMs - now));
        state.debounce = scheduler.setTimer(delay, async () => {
            state.debounce = null;
            await this.runBatch(incidentId);
        });
    }

    /** Starts a batch unless one is already running, in which case it returns that one. */
    private runBatch(incidentId: string): Promise<BatchOutcome> {
        const state = this.state(incidentId);
        if (state.inFlight) {
            return state.inFlight;
        }
        if (state.paused) {
            // A rebuild is running; it covers everything stored so far.
            return Promise.resolve("empty");
        }
        const { scheduler } = this.deps.runtimes.get(incidentId);
        if (state.debounce) {
            scheduler.clearTimer(state.debounce);
            state.debounce = null;
        }
        if (state.retry) {
            scheduler.clearTimer(state.retry);
            state.retry = null;
        }
        state.firstPendingAt = null;

        const run = this.process(incidentId, state, state.epoch)
            .catch((error: unknown): Processed => {
                // process() handles model failures itself; this catches store
                // errors so a stuck `inFlight` can never block the incident.
                console.error(
                    "[analyzer] batch failed",
                    error instanceof Error ? error.message : error,
                );
                return { outcome: "failed", lastSeqAtStart: 0 };
            })
            .then((processed) => {
                state.inFlight = null;
                this.afterBatch(incidentId, processed);
                return processed.outcome;
            });
        state.inFlight = run;
        return run;
    }

    private afterBatch(incidentId: string, processed: Processed): void {
        if (!this.states.has(incidentId)) {
            return; // disposed while the call was running
        }
        const state = this.state(incidentId);
        const { scheduler } = this.deps.runtimes.get(incidentId);
        const status = this.deps.store.getAnalysisStatus(incidentId);
        if (state.paused || status.cursorSeq >= status.lastSeq) {
            return;
        }
        if (processed.outcome === "failed") {
            if (!state.retry) {
                state.retry = scheduler.setTimer(this.options.retryDelayMs, async () => {
                    state.retry = null;
                    await this.runBatch(incidentId);
                });
            }
            return;
        }
        // The batch was capped and older utterances are still waiting: go now.
        // Otherwise only utterances that arrived during the call remain, and
        // they get the normal debounce.
        const backlog = processed.lastSeqAtStart > status.cursorSeq;
        this.scheduleDebounced(incidentId, backlog);
    }

    private async process(
        incidentId: string,
        state: IncidentAnalysisState,
        epoch: number,
    ): Promise<Processed> {
        const { store, bus } = this.deps;
        const runtime = this.deps.runtimes.get(incidentId);
        const llm = runtime.llm;
        const status = store.getAnalysisStatus(incidentId);
        const empty: Processed = { outcome: "empty", lastSeqAtStart: status.lastSeq };
        const incident = store.getIncident(incidentId);
        if (!llm || !incident) {
            return empty;
        }

        const pending = store.listUtterances(incidentId, status.cursorSeq);
        if (pending.length === 0) {
            return empty;
        }
        // Up to batchSize live utterances. Recovered ones in between are
        // stepped over: only a rebuild analyzes them, in speech order.
        const window: Utterance[] = [];
        let liveCount = 0;
        for (const utterance of pending) {
            if (utterance.source !== "recovered") {
                if (liveCount === this.options.batchSize) break;
                liveCount++;
            }
            window.push(utterance);
        }
        const last = window[window.length - 1];
        const batch = window.filter((u) => u.source !== "recovered");
        if (batch.length === 0) {
            // Only recovered lines (their rebuild failed): move the cursor past them.
            const updated = store.commitAnalysis(incidentId, {
                cursorSeq: last.seq,
                timeline: [],
                actions: [],
                situation: null,
            });
            bus.publish(incidentId, { type: "analysis", analysis: updated });
            return { outcome: "committed", lastSeqAtStart: status.lastSeq };
        }
        const all = store.listUtterances(incidentId);
        const context = inSpokenOrder(all.filter((u) => u.seq <= status.cursorSeq)).slice(
            -this.options.contextSize,
        );
        const timeline = store.listTimeline(incidentId);
        const actions = store.listActions(incidentId);
        const situation = store.getSituation(incidentId);
        const input = this.analyzeInput(incidentId, {
            timeline,
            actions,
            situation,
            context,
            batch,
        });
        if (!input) {
            return empty;
        }

        const first = batch[0];
        const range = batch.length === 1 ? first.id : `${first.id}-${batch[batch.length - 1].id}`;
        const { proposal, error: lastError, call } = await this.propose(llm, input);

        // Deleted while the model was answering: there is nothing left to write to.
        if (!store.getIncident(incidentId)) {
            return { outcome: "failed", lastSeqAtStart: status.lastSeq };
        }
        // A rebuild started (or the incident was released) meanwhile: this
        // batch was built on a record that is about to be replaced.
        if (state.epoch !== epoch || this.states.get(incidentId) !== state) {
            return { outcome: "discarded", lastSeqAtStart: status.lastSeq };
        }

        if (!proposal) {
            const message = describeError(lastError);
            const updated = store.recordAnalysisError(incidentId, message);
            bus.publish(incidentId, { type: "analysis", analysis: updated });
            this.activity(
                incidentId,
                "warn",
                `Analysis of ${range} failed: ${message}. Will retry in ${Math.round(this.options.retryDelayMs / 1000)}s.`,
            );
            return { outcome: "failed", lastSeqAtStart: status.lastSeq };
        }

        // Claims may cite anything said up to the end of this batch, not
        // utterances the model has not been shown.
        const citable = all.filter((u) => u.seq <= last.seq);
        const accepted = guardProposal(proposal, {
            utterances: citable,
            timeline,
            actions,
            situation,
        });
        const commit = {
            ...reduceAnalysis({
                incidentId,
                cursorSeq: last.seq,
                now: isoNow(runtime.scheduler),
                accepted,
                timeline,
                actions,
                utterances: citable,
                idFloor: store.recordIdFloor?.(incidentId),
            }),
            batch: {
                kind: "live" as const,
                utteranceIds: batch.map((u) => u.id),
                modelCallId: call.modelCallId ?? null,
            },
        };

        let updated: AnalysisStatus;
        try {
            updated = store.commitAnalysis(incidentId, commit);
        } catch (error) {
            // For example the incident was deleted mid-call. Nothing was
            // written, so there is nothing to publish.
            console.error(
                "[analyzer] commit failed",
                error instanceof Error ? error.message : error,
            );
            return { outcome: "failed", lastSeqAtStart: status.lastSeq };
        }

        if (commit.timeline.length > 0) {
            bus.publish(incidentId, { type: "timeline", entries: commit.timeline });
        }
        if (commit.actions.length > 0) {
            bus.publish(incidentId, { type: "actions", actions: commit.actions });
        }
        if (commit.situation) {
            bus.publish(incidentId, { type: "situation", situation: commit.situation });
        }
        bus.publish(incidentId, { type: "analysis", analysis: updated });
        if (commit.timeline.length > 0 || commit.actions.length > 0 || commit.situation) {
            this.deps.hooks?.recordUpdated(incidentId, {
                rebuilt: false,
                before: { timeline, actions, situation },
                timeline: commit.timeline,
                actions: commit.actions,
                situation: commit.situation,
            });
        }

        // A postmortem written before this batch no longer reflects the record.
        const latest = store.getLatestPostmortem(incidentId);
        if (latest && !latest.stale && latest.analysisRevision < updated.revision) {
            const stale = store.markPostmortemStale(incidentId);
            if (stale) {
                bus.publish(incidentId, { type: "postmortem", postmortem: stale });
            }
        }

        const notes = accepted.rejections.slice(0, this.options.maxRejectionNotes);
        for (const rejection of notes) {
            this.activity(incidentId, "info", `Guard (${range}): ${describeRejection(rejection)}`);
        }
        const more = accepted.rejections.length - notes.length;
        if (more > 0) {
            this.activity(
                incidentId,
                "info",
                `Guard (${range}): ${more} more claim(s) dropped or downgraded`,
            );
        }
        return { outcome: "committed", lastSeqAtStart: status.lastSeq };
    }

    /** The model input for one batch, or null if the incident is gone. */
    private analyzeInput(
        incidentId: string,
        record: {
            timeline: TimelineEntry[];
            actions: ActionItem[];
            situation: Situation | null;
            context: Utterance[];
            batch: Utterance[];
        },
    ): AnalyzeInput | null {
        const { store } = this.deps;
        const incident = store.getIncident(incidentId);
        if (!incident) return null;
        const participants = [
            ...new Set(
                store
                    .listParticipants(incidentId)
                    .filter((p) => !p.isBot)
                    .map((p) => p.name),
            ),
        ];
        return {
            incident: {
                id: incident.id,
                title: incident.title,
                service: incident.service,
                severity: incident.severity,
            },
            timeline: record.timeline,
            actions: record.actions,
            situation: record.situation,
            context: record.context,
            utterances: record.batch,
            participants,
        };
    }

    /**
     * One model call, retried once straight away: most failures here are
     * transient (a 529, a dropped connection, an occasional malformed reply).
     * `call` is filled in by the provider (token usage) and the diagnostics
     * recorder (the stored model call), so a batch can point at its call.
     */
    private async propose(
        llm: LlmProvider,
        input: AnalyzeInput,
    ): Promise<{ proposal: AnalysisProposal | null; error: unknown; call: CallInfo }> {
        const call: CallInfo = {};
        let error: unknown = null;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const proposal = AnalysisProposalSchema.parse(await llm.analyze(input, call));
                return { proposal, error, call };
            } catch (caught) {
                error = caught;
            }
        }
        return { proposal: null, error, call };
    }

    /**
     * The whole transcript, analyzed batch by batch in speech order, into a
     * fresh record held in memory. Each batch sees only what was said up to
     * its end, exactly as live analysis would have, so a correction later in
     * the call still overrides an earlier claim. Throws if a model call fails.
     */
    private async analyzeInSpokenOrder(
        incidentId: string,
        llm: LlmProvider,
    ): Promise<RebuiltRecord> {
        const { store } = this.deps;
        const runtime = this.deps.runtimes.get(incidentId);
        const ordered = inSpokenOrder(store.listUtterances(incidentId));
        const idFloor = store.recordIdFloor?.(incidentId) ?? {
            timeline: maxId(store.listTimeline(incidentId)),
            action: maxId(store.listActions(incidentId)),
        };
        let timeline: TimelineEntry[] = [];
        let actions: ActionItem[] = [];
        let situation: Situation | null = null;
        let rejected = 0;
        const batches: NonNullable<RebuiltRecord["batches"]> = [];

        for (let start = 0; start < ordered.length; start += this.options.batchSize) {
            const batch = ordered.slice(start, start + this.options.batchSize);
            const citable = ordered.slice(0, start + batch.length);
            const context = ordered.slice(Math.max(0, start - this.options.contextSize), start);
            const input = this.analyzeInput(incidentId, {
                timeline,
                actions,
                situation,
                context,
                batch,
            });
            if (!input) throw new Error("the incident was deleted");
            const { proposal, error, call } = await this.propose(llm, input);
            if (!proposal) throw error ?? new Error("no proposal");
            batches.push({
                utteranceIds: batch.map((u) => u.id),
                modelCallId: call.modelCallId ?? null,
            });

            const accepted = guardProposal(proposal, {
                utterances: citable,
                timeline,
                actions,
                situation,
            });
            rejected += accepted.rejections.length;
            const commit = reduceAnalysis({
                incidentId,
                cursorSeq: 0,
                now: isoNow(runtime.scheduler),
                accepted,
                timeline,
                actions,
                utterances: citable,
                idFloor,
            });
            timeline = upsertById(timeline, commit.timeline);
            actions = upsertById(actions, commit.actions);
            situation = commit.situation ?? situation;
        }
        if (rejected > 0) {
            this.activity(
                incidentId,
                "info",
                `Guard (rebuild): ${rejected} claim(s) dropped or downgraded`,
            );
        }
        return {
            cursorSeq: Math.max(0, ...ordered.map((u) => u.seq)),
            batches,
            timeline,
            actions,
            situation,
        };
    }

    private publishRebuilt(incidentId: string, analysis: AnalysisStatus): void {
        const { store, bus } = this.deps;
        bus.publish(incidentId, { type: "timeline", entries: store.listTimeline(incidentId) });
        bus.publish(incidentId, { type: "actions", actions: store.listActions(incidentId) });
        const situation = store.getSituation(incidentId);
        if (situation) bus.publish(incidentId, { type: "situation", situation });
        bus.publish(incidentId, { type: "analysis", analysis });
        const latest = store.getLatestPostmortem(incidentId);
        if (latest && !latest.stale && latest.analysisRevision < analysis.revision) {
            const stale = store.markPostmortemStale(incidentId);
            if (stale) bus.publish(incidentId, { type: "postmortem", postmortem: stale });
        }
    }

    /** Lets live analysis pick up anything that arrived while the rebuild ran. */
    private resumeAfterRebuild(incidentId: string, state: IncidentAnalysisState): void {
        if (this.states.get(incidentId) !== state || !this.deps.runtimes.get(incidentId).llm) {
            return;
        }
        const status = this.deps.store.getAnalysisStatus(incidentId);
        if (status.cursorSeq < status.lastSeq) this.scheduleDebounced(incidentId);
    }

    private activity(incidentId: string, level: "info" | "warn", message: string): void {
        const item = this.deps.store.addActivity({ incidentId, level, source: "llm", message });
        this.deps.bus.publish(incidentId, { type: "activity", item });
    }
}

interface Processed {
    outcome: BatchOutcome;
    /** The last stored utterance seq when the batch started. */
    lastSeqAtStart: number;
}

function upsertById<T extends { id: string }>(list: T[], rows: T[]): T[] {
    const byId = new Map(list.map((item) => [item.id, item]));
    for (const row of rows) byId.set(row.id, row);
    return [...byId.values()];
}

function maxId(rows: { id: string }[]): number {
    return Math.max(0, ...rows.map((row) => Number.parseInt(row.id.slice(1), 10) || 0));
}

/** Error text for the dashboard. Never includes model output or transcript text. */
function describeError(error: unknown): string {
    if (error instanceof LlmError) {
        return error.message;
    }
    if (error instanceof ZodError) {
        return "model output did not match the expected shape";
    }
    return "unexpected error during analysis";
}
