import type { ReconciliationSummary } from "../../shared/api";
import type { Incident, Postmortem } from "../../shared/domain";
import type { WorkflowDeps } from "./ports";

/**
 * Turns a finished call into a postmortem draft without racing the last of
 * the data.
 *
 * When Recall reports bot.call_ended, the final transcript events, Recall's
 * webhook retries and the analysis of the last utterances can all still be in
 * flight. Writing the report immediately could miss the sentence that said
 * the rollback worked. So the finalizer waits, up to a limit, until:
 *
 *   1. no webhook for the incident is still waiting to be processed,
 *   2. the transcript has been quiet for a few seconds (Recall sends nothing
 *      after bot.done, which arrives about two seconds after call_ended), and
 *   3. the analyzer has caught up with the last utterance, and
 *   4. no transcript reconciliation is running (reconcile.ts). transcript.done
 *      arrives about two seconds after call_ended, so the first report
 *      normally already includes any recovered lines.
 *
 * If the limit is reached, the report is written anyway and marked
 * incomplete with the reason. Anything that arrives later marks the report
 * stale and triggers one regeneration. A reconciliation that recovers lines
 * after a report exists, in any state, triggers at most one regeneration.
 *
 *   ending ──(caught up, or timed out)──▶ finalizing ──▶ completed
 */

export interface FinalizeOptions {
    /** Longest the finalizer waits for the conditions above. */
    maxWaitMs: number;
    /** How long the transcript must be quiet after the call ended. */
    quietMs: number;
    /** How often the conditions are re-checked. */
    pollMs: number;
    /** After an incomplete report, how long to keep watching for analysis to catch up. */
    lateAnalysisWindowMs: number;
}

export const DEFAULT_FINALIZE_OPTIONS: FinalizeOptions = {
    maxWaitMs: 90_000,
    quietMs: 10_000,
    pollMs: 1_000,
    lateAnalysisWindowMs: 120_000,
};

/** What the finalizer needs from the analyzer. */
export interface AnalysisDrainer {
    drain(incidentId: string, timeoutMs: number): Promise<{ drained: boolean }>;
    /** True while the analyzer is backing off after a failed batch. */
    isRetryPending(incidentId: string): boolean;
}

/** What the finalizer needs from transcript reconciliation. */
export interface ReconciliationStatus {
    isRunning(incidentId: string): boolean;
}

/** Writes and stores one postmortem revision; implemented in postmortem.ts. */
export type PostmortemGenerator = (
    incidentId: string,
    status: { complete: boolean; incompleteReason: string | null },
) => Promise<Postmortem>;

export class Finalizer {
    private readonly running = new Set<string>();
    private readonly lastUtteranceAtMs = new Map<string, number>();
    /** The last queued postmortem generation per incident; see inOrder(). */
    private readonly generations = new Map<string, Promise<void>>();

    constructor(
        private readonly deps: WorkflowDeps,
        private readonly analyzer: AnalysisDrainer,
        private readonly generate: PostmortemGenerator,
        /** Number of stored webhooks for this incident not yet processed. */
        private readonly pendingEventCount: (incidentId: string) => number,
        /** Called once an incident is completed and nothing more is pending for it. */
        private readonly finished: (incidentId: string) => void = () => {},
        private readonly options: FinalizeOptions = DEFAULT_FINALIZE_OPTIONS,
        private readonly reconciliation: ReconciliationStatus = { isRunning: () => false },
    ) {}

    /** Hook: the incident changed capture state. */
    stateChanged(incidentId: string, incident: Incident): void {
        if (incident.state === "ending") background("finalize", this.finalize(incidentId));
    }

    /** Hook: a finalized utterance was stored. */
    utteranceAdded(incidentId: string): void {
        const scheduler = this.deps.runtimes.get(incidentId).scheduler;
        this.lastUtteranceAtMs.set(incidentId, scheduler.now());
        background("late data", this.onLateData(incidentId));
    }

    /**
     * Hook: transcript reconciliation finished. If it recovered lines and a
     * report already exists that does not include them, write one new
     * revision. Runs in the per-incident queue, after any generation already
     * under way, whether the incident is ending, finalizing or completed.
     */
    reconciliationFinished(incidentId: string, summary: ReconciliationSummary): void {
        if (summary.recovered === 0) return;
        background("reconciliation", this.afterReconciliation(incidentId));
    }

    /** Dashboard "Regenerate": write a fresh revision from whatever exists now. */
    regenerate(incidentId: string): Promise<Postmortem> {
        return this.inOrder(incidentId, () => {
            const status = this.deps.store.getAnalysisStatus(incidentId);
            const behind = status.lastSeq - status.cursorSeq;
            return this.generate(incidentId, {
                complete: behind <= 0,
                incompleteReason:
                    behind > 0
                        ? `Analysis had not finished: ${behind} utterance(s) were not yet analyzed.`
                        : null,
            });
        });
    }

    /** Forgets everything held for an incident that is finished or deleted. */
    dispose(incidentId: string): void {
        this.lastUtteranceAtMs.delete(incidentId);
    }

    async finalize(incidentId: string): Promise<void> {
        if (this.running.has(incidentId)) return;
        const { store, runtimes } = this.deps;
        const runtime = runtimes.get(incidentId);
        const scheduler = runtime.scheduler;
        this.running.add(incidentId);
        try {
            if (store.getIncident(incidentId)?.state !== "ending") return;
            const startedMs = scheduler.now();

            // Transcript-only mode: there is no analysis to write a report from.
            if (!runtime.llm) {
                this.setState(
                    incidentId,
                    "completed",
                    "Transcript captured. No postmortem: no model is configured.",
                );
                this.finished(incidentId);
                return;
            }

            const reasons = await this.waitUntilSettled(incidentId, startedMs);

            // Compare-and-set: only the first finalizer run moves the state on,
            // so a repeated call_ended or done notification does nothing.
            if (store.getIncident(incidentId)?.state !== "ending") return;
            this.setState(incidentId, "finalizing", "Writing the postmortem draft");

            const complete = reasons.length === 0;
            try {
                await this.inOrder(incidentId, () =>
                    this.generate(incidentId, {
                        complete,
                        incompleteReason: complete ? null : reasons.join(" "),
                    }),
                );
            } catch (error) {
                this.reportFailure(
                    incidentId,
                    `Postmortem generation failed: ${errorMessage(error)}. Use Regenerate to try again.`,
                );
            }
            if (!store.getIncident(incidentId)) return;
            this.setState(incidentId, "completed", null);

            if (complete) {
                this.finished(incidentId);
            } else {
                this.watchForLateAnalysis(incidentId);
            }
        } finally {
            this.running.delete(incidentId);
        }
    }

    /** Polls until the three conditions hold or maxWaitMs passes. Returns what was still missing. */
    private async waitUntilSettled(incidentId: string, startedMs: number): Promise<string[]> {
        const { store, runtimes } = this.deps;
        const scheduler = runtimes.get(incidentId).scheduler;

        for (;;) {
            // Deleted while waiting: finalize() sees the state is gone and stops.
            if (!store.getIncident(incidentId)) return [];
            const now = scheduler.now();
            const lastData = Math.max(startedMs, this.lastUtteranceAtMs.get(incidentId) ?? 0);
            const pending = this.pendingEventCount(incidentId);
            const quiet = now - lastData >= this.options.quietMs;
            const status = store.getAnalysisStatus(incidentId);
            const analyzed = status.cursorSeq >= status.lastSeq;
            const reconciling = this.reconciliation.isRunning(incidentId);

            if (pending === 0 && quiet && analyzed && !reconciling) return [];

            const remaining = startedMs + this.options.maxWaitMs - now;
            if (remaining <= 0) {
                const reasons: string[] = [];
                if (pending > 0)
                    reasons.push(`${pending} webhook event(s) were still being processed.`);
                if (!quiet)
                    reasons.push("Transcript was still arriving when the report was written.");
                if (!analyzed) {
                    reasons.push(
                        `Analysis had not finished: ${status.lastSeq - status.cursorSeq} utterance(s) were not yet analyzed.`,
                    );
                }
                if (reconciling) {
                    reasons.push(
                        "Reconciliation with Recall's stored transcript had not finished.",
                    );
                }
                return reasons;
            }

            // Ask the analyzer to flush now rather than wait for its debounce,
            // unless it is backing off after a failure: its retry timer will
            // try again, and asking sooner would call a broken model back to back.
            if (pending === 0 && quiet && !analyzed && !this.analyzer.isRetryPending(incidentId)) {
                const { drained } = await this.analyzer.drain(incidentId, remaining);
                if (drained) continue;
                // A failed batch makes drain() return at once, so fall through
                // to the sleep below instead of looping straight back.
            }
            await this.sleep(incidentId, Math.min(this.options.pollMs, remaining));
        }
    }

    /** Late transcript after a report exists: mark it stale and regenerate once. */
    private async onLateData(incidentId: string): Promise<void> {
        const { store, bus } = this.deps;
        const incident = store.getIncident(incidentId);
        const latest = store.getLatestPostmortem(incidentId);
        if (!incident || incident.state !== "completed" || !latest || latest.stale) return;
        const stale = store.markPostmortemStale(incidentId);
        if (stale) bus.publish(incidentId, { type: "postmortem", postmortem: stale });
        const { drained } = await this.analyzer.drain(incidentId, this.options.maxWaitMs);
        await this.regenerateQuietly(incidentId, drained);
        this.finished(incidentId);
    }

    private async afterReconciliation(incidentId: string): Promise<void> {
        const { store } = this.deps;
        // Let a generation already queued (the finalizer's own report) finish first.
        await this.inOrder(incidentId, async () => undefined);
        const latest = store.getLatestPostmortem(incidentId);
        // No report yet: the finalizer will write it from the store, recovered lines included.
        if (!latest || !store.getIncident(incidentId)) return;
        const status = store.getAnalysisStatus(incidentId);
        if (
            latest.coversThroughSeq >= status.lastSeq &&
            latest.analysisRevision >= status.revision
        ) {
            return; // already written from the reconciled record
        }
        const { drained } = await this.analyzer.drain(incidentId, this.options.maxWaitMs);
        await this.regenerateQuietly(incidentId, drained);
        if (store.getIncident(incidentId)?.state === "completed") this.finished(incidentId);
    }

    /** After an incomplete report, regenerate once if analysis catches up within the window. */
    private watchForLateAnalysis(incidentId: string): void {
        const watch = async () => {
            const { drained } = await this.analyzer.drain(
                incidentId,
                this.options.lateAnalysisWindowMs,
            );
            const latest = this.deps.store.getLatestPostmortem(incidentId);
            const status = this.deps.store.getAnalysisStatus(incidentId);
            const changed =
                !latest ||
                status.revision !== latest.analysisRevision ||
                status.lastSeq !== latest.coversThroughSeq;
            if (drained && changed) await this.regenerateQuietly(incidentId, true);
            this.finished(incidentId);
        };
        background("late analysis", watch());
    }

    private async regenerateQuietly(incidentId: string, drained: boolean): Promise<void> {
        try {
            await this.inOrder(incidentId, () =>
                this.generate(incidentId, {
                    complete: drained,
                    incompleteReason: drained
                        ? null
                        : "Analysis had not caught up with late transcript.",
                }),
            );
        } catch (error) {
            this.reportFailure(
                incidentId,
                `Postmortem regeneration failed: ${errorMessage(error)}`,
            );
        }
    }

    /**
     * Runs postmortem generations for one incident one at a time. A draft
     * reads the analysis revision before its model call but gets its own
     * revision number when saved, so two overlapping generations could
     * leave the older record as the latest revision.
     */
    private inOrder<T>(incidentId: string, task: () => Promise<T>): Promise<T> {
        const previous = this.generations.get(incidentId) ?? Promise.resolve();
        const result = previous.then(task);
        const tail = result.then(
            () => undefined,
            () => undefined,
        );
        this.generations.set(incidentId, tail);
        // Drop the entry once the queue is empty, so it never outlives the work.
        void tail.then(() => {
            if (this.generations.get(incidentId) === tail) this.generations.delete(incidentId);
        });
        return result;
    }

    /** Records a failure, unless the incident was deleted while the work ran. */
    private reportFailure(incidentId: string, message: string): void {
        const { store, bus } = this.deps;
        if (!store.getIncident(incidentId)) return;
        const item = store.addActivity({ incidentId, level: "error", source: "llm", message });
        bus.publish(incidentId, { type: "activity", item });
    }

    private setState(
        incidentId: string,
        state: Incident["state"],
        stateDetail: string | null,
    ): void {
        const incident = this.deps.store.updateIncident(incidentId, { state, stateDetail });
        this.deps.bus.publish(incidentId, { type: "incident", incident });
    }

    private sleep(incidentId: string, ms: number): Promise<void> {
        const scheduler = this.deps.runtimes.get(incidentId).scheduler;
        return new Promise((resolve) => scheduler.setTimer(ms, resolve));
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Hooks must return at once, so their work runs unawaited; log failures instead of crashing. */
function background(what: string, work: Promise<void>): void {
    work.catch((error: unknown) => {
        console.error(`[finalizer] ${what} failed`, error);
    });
}
