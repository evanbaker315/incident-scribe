import { ZodError } from "zod";
import type { AnalysisStatus } from "../../shared/domain";
import { isoNow, type TimerHandle } from "../lib/clock";
import { LlmError, type AnalysisProposal, type AnalyzeInput, type CallInfo } from "../llm/provider";
import { AnalysisProposalSchema, describeRejection, guardProposal } from "./guards";
import type { WorkflowDeps } from "./ports";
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

type BatchOutcome = "empty" | "committed" | "failed";

interface IncidentAnalysisState {
    /** Scheduler time of the first utterance not yet picked up by a batch. */
    firstPendingAt: number | null;
    debounce: TimerHandle | null;
    /** Set while backing off after a failure. */
    retry: TimerHandle | null;
    inFlight: Promise<BatchOutcome> | null;
}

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
        if (state.inFlight || state.retry) {
            // The running batch, or the pending retry, will pick these up.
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

    private state(incidentId: string): IncidentAnalysisState {
        let state = this.states.get(incidentId);
        if (!state) {
            state = { firstPendingAt: null, debounce: null, retry: null, inFlight: null };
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

        const run = this.process(incidentId)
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
        if (status.cursorSeq >= status.lastSeq) {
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

    private async process(incidentId: string): Promise<Processed> {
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
        const batch = pending.slice(0, this.options.batchSize);
        const last = batch[batch.length - 1];
        const all = store.listUtterances(incidentId);
        const context = all
            .filter((u) => u.seq <= status.cursorSeq)
            .slice(-this.options.contextSize);
        const timeline = store.listTimeline(incidentId);
        const actions = store.listActions(incidentId);
        const situation = store.getSituation(incidentId);
        const participants = [
            ...new Set(
                store
                    .listParticipants(incidentId)
                    .filter((p) => !p.isBot)
                    .map((p) => p.name),
            ),
        ];

        const input: AnalyzeInput = {
            incident: {
                id: incident.id,
                title: incident.title,
                service: incident.service,
                severity: incident.severity,
            },
            timeline,
            actions,
            situation,
            context,
            utterances: batch,
            participants,
        };

        const range = batch.length === 1 ? batch[0].id : `${batch[0].id}-${last.id}`;
        let proposal: AnalysisProposal | null = null;
        let lastError: unknown = null;
        // Filled in by the provider (token usage) and the diagnostics recorder
        // (the stored model call), so the batch can point at the call behind it.
        const call: CallInfo = {};
        // One immediate retry: most failures here are transient (a 529, a
        // dropped connection, an occasional malformed reply).
        for (let attempt = 0; attempt < 2 && !proposal; attempt++) {
            try {
                const raw = await llm.analyze(input, call);
                proposal = AnalysisProposalSchema.parse(raw);
            } catch (error) {
                lastError = error;
            }
        }

        // Deleted while the model was answering: there is nothing left to write to.
        if (!store.getIncident(incidentId)) {
            return { outcome: "failed", lastSeqAtStart: status.lastSeq };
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
