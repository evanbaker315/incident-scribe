import type { ReconciliationSummary } from "../../shared/api";
import type { Utterance } from "../../shared/domain";
import { isoNow, type Scheduler } from "../lib/clock";
import type { StoredSegment } from "../recall/normalize";
import type { RebuildOutcome } from "./analyzer";
import type { IncidentStore, TranscriptRef, WorkflowDeps } from "./ports";
import { compareWords, overlapsLine, type SpeechRun } from "./transcriptMatch";

/**
 * Transcript reconciliation: after the call, fills in finalized lines that
 * never arrived live (for example because the webhook listener was down long
 * enough for Recall's retries to run out).
 *
 *   transcript.done ──▶ Retrieve Transcript ──▶ download ──▶ compare with what
 *   arrived live ──▶ insert only the missing lines ("recovered") ──▶ rebuild
 *   the record in speech order ──▶ reconciliationFinished
 *
 * - The app cannot list webhooks it never received, so the result is shown as
 *   a comparison: captured live N, stored transcript M, recovered K.
 * - Matching is conservative (transcriptMatch.ts): a line that might be a
 *   duplicate is skipped and counted, never inserted.
 * - Recovered lines get new IDs; no existing utterance ID changes, so every
 *   citation stays valid. They do not go through ingest's utteranceAdded,
 *   because live analysis must not treat them as the newest thing said.
 * - The job is registered as running per incident. The finalizer waits for it
 *   before writing the postmortem, and regenerates once if it finishes later.
 * - Never for zero-data-retention incidents (Recall kept nothing) or replay.
 */

/** Recall's stored transcript, already translated into app terms (recall/client.ts). */
export interface StoredTranscriptSource {
    fetchStoredTranscript(
        transcriptId: string,
        options: { scheduler: Pick<Scheduler, "setTimer"> },
    ): Promise<StoredSegment[]>;
}

/** What reconciliation needs from the analyzer. */
export interface RecordRebuilder {
    rebuildAfter(incidentId: string, change: () => void | Promise<void>): Promise<RebuildOutcome>;
}

export interface ReconcileStore extends IncidentStore {
    /** Inserts a recovered line with the next seq; null if this source ID is already stored. */
    addRecoveredUtterance(
        incidentId: string,
        input: {
            sourceId: string;
            participantId: string | null;
            speaker: string;
            text: string;
            startedAt: string;
            startOffsetSec: number | null;
            endOffsetSec: number | null;
        },
    ): Utterance | null;
    getReconciliation(incidentId: string): ReconciliationSummary | null;
    saveReconciliation(incidentId: string, summary: ReconciliationSummary): void;
    /** Incidents whose saved reconciliation summary still says "running". */
    listIncidentsWithReconciliationRunning(): string[];
}

export interface ReconcilerDeps extends Omit<WorkflowDeps, "store"> {
    store: ReconcileStore;
}

export class Reconciler {
    /** Incidents with a reconciliation in progress, and its result. */
    private readonly running = new Map<string, Promise<ReconciliationSummary>>();

    constructor(
        private readonly deps: ReconcilerDeps,
        /** null when live mode is not configured. */
        private readonly source: StoredTranscriptSource | null,
        private readonly rebuilder: RecordRebuilder,
    ) {}

    /** Hook: Recall's stored transcript is ready. */
    transcriptDone(incidentId: string, ref: TranscriptRef): void {
        this.reconcile(incidentId, ref).catch((error: unknown) => {
            console.error("[reconcile] failed", error);
        });
    }

    isRunning(incidentId: string): boolean {
        return this.running.has(incidentId);
    }

    /**
     * At startup: a reconciliation cut off by a restart is still saved as
     * "running". Run it again from the saved transcript ID (a repeat inserts
     * nothing it already inserted), or mark it failed if there is none.
     */
    resumeInterrupted(): void {
        for (const incidentId of this.deps.store.listIncidentsWithReconciliationRunning()) {
            const saved = this.deps.store.getReconciliation(incidentId);
            const transcriptId = saved?.transcriptId ?? null;
            if (transcriptId) {
                this.transcriptDone(incidentId, { botId: null, transcriptId, recordingId: null });
            } else {
                this.publish(
                    incidentId,
                    this.summary(incidentId, {
                        status: "failed",
                        reason: "Interrupted by a restart. The live transcript is unchanged.",
                    }),
                );
            }
        }
    }

    /**
     * Runs one reconciliation. A second transcript.done while one is running
     * joins it; one arriving later runs again, and finds nothing new to add.
     */
    reconcile(incidentId: string, ref: TranscriptRef): Promise<ReconciliationSummary> {
        const existing = this.running.get(incidentId);
        if (existing) return existing;
        const job = this.run(incidentId, ref)
            .catch((error: unknown) =>
                this.summary(incidentId, {
                    status: "failed",
                    reason: `Unexpected error: ${error instanceof Error ? error.message : String(error)}`,
                }),
            )
            .then((summary) => {
                // No longer running before anyone hears it finished.
                this.running.delete(incidentId);
                this.finish(incidentId, summary);
                return summary;
            });
        this.running.set(incidentId, job);
        return job;
    }

    // -----------------------------------------------------------------------

    private async run(incidentId: string, ref: TranscriptRef): Promise<ReconciliationSummary> {
        const { store } = this.deps;
        const incident = store.getIncident(incidentId);
        if (!incident) return this.summary(incidentId, { status: "skipped", reason: "deleted" });

        // The ZDR check comes first and needs nothing else: no fetch is ever
        // attempted for an incident whose transcript Recall did not keep.
        if (incident.retention === "none") {
            return this.summary(incidentId, {
                status: "skipped",
                reason: "Zero data retention: Recall kept no transcript to compare with.",
            });
        }
        if (incident.mode !== "live") {
            return this.summary(incidentId, {
                status: "skipped",
                reason: "Simulated incident: there is no stored transcript.",
            });
        }
        if (!this.source) {
            return this.summary(incidentId, {
                status: "skipped",
                reason: "Live mode is not configured.",
            });
        }
        if (!ref.transcriptId) {
            return this.summary(incidentId, {
                status: "skipped",
                reason: "transcript.done carried no transcript ID.",
            });
        }

        // The transcript ID is saved so a restart can resume the job.
        const transcriptId = ref.transcriptId;
        this.publish(incidentId, this.summary(incidentId, { status: "running", transcriptId }));
        const scheduler = this.deps.runtimes.get(incidentId).scheduler;
        let segments: StoredSegment[];
        try {
            segments = await this.source.fetchStoredTranscript(ref.transcriptId, { scheduler });
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            this.activity(
                incidentId,
                "warn",
                `Could not fetch Recall's stored transcript: ${reason}. The live transcript is unchanged.`,
            );
            return this.summary(incidentId, { status: "failed", reason, transcriptId });
        }

        // Recall merges a speaker's turns into long segments, so the
        // comparison is word by word (transcriptMatch.ts).
        const comparison = compareWords(segments, store.listUtterances(incidentId));
        const { missing, possibleDuplicates } = comparison;
        const counts = {
            transcriptId,
            storedTranscript: comparison.storedRuns,
            storedWords: comparison.storedWords,
            possibleDuplicates,
        };
        if (missing.length === 0) {
            return this.summary(incidentId, { status: "done", ...counts });
        }

        let recovered = 0;
        let arrivedMeanwhile = 0;
        const outcome = await this.rebuilder.rebuildAfter(incidentId, () => {
            for (const run of missing) {
                if (!store.getIncident(incidentId)) return;
                // A Recall retry may have delivered the line live while the
                // rebuild waited for analysis to pause.
                if (overlapsLine(run, store.listUtterances(incidentId))) {
                    arrivedMeanwhile++;
                    continue;
                }
                const utterance = store.addRecoveredUtterance(incidentId, {
                    // Unique per transcript and position, so a repeat inserts nothing.
                    sourceId: `recovered:${ref.transcriptId}:${run.position}`,
                    participantId: run.participantId,
                    speaker: run.speaker,
                    text: run.text,
                    startedAt: this.startedAt(incidentId, run),
                    startOffsetSec: run.startOffsetSec,
                    endOffsetSec: run.endOffsetSec,
                });
                if (!utterance) continue;
                recovered++;
                this.deps.bus.publish(incidentId, { type: "utterance", utterance });
            }
            this.deps.bus.publish(incidentId, {
                type: "analysis",
                analysis: store.getAnalysisStatus(incidentId),
            });
        });

        const rebuilt = outcome.status === "rebuilt";
        const reason = rebuilt ? null : `Record not rebuilt: ${outcome.reason}`;
        if (recovered > 0) {
            this.activity(
                incidentId,
                rebuilt ? "info" : "warn",
                `Recovered ${recovered} utterance(s) from Recall's stored transcript. ` +
                    (rebuilt
                        ? "The incident record was rebuilt in speech order."
                        : `${reason}. They are in the transcript but not in the timeline.`),
            );
        }
        return this.summary(incidentId, {
            status: "done",
            ...counts,
            possibleDuplicates: possibleDuplicates + arrivedMeanwhile,
            recovered,
            rebuilt: rebuilt && recovered > 0,
            reason,
        });
    }

    /**
     * Wall-clock start for a recovered line: Recall's absolute timestamp, or
     * the recording start plus the line's offset (absolute can be null).
     */
    private startedAt(incidentId: string, run: SpeechRun): string {
        if (run.startedAt) return run.startedAt;
        const recordingStart = this.deps.store.getIncident(incidentId)?.recordingStartedAt;
        if (recordingStart) {
            const ms = Date.parse(recordingStart) + run.startOffsetSec * 1000;
            if (Number.isFinite(ms)) return new Date(ms).toISOString();
        }
        return isoNow(this.deps.runtimes.get(incidentId).scheduler);
    }

    private summary(
        incidentId: string,
        fields: Partial<ReconciliationSummary> & Pick<ReconciliationSummary, "status">,
    ): ReconciliationSummary {
        const live = this.deps.store
            .listUtterances(incidentId)
            .filter((u) => u.source !== "recovered").length;
        const finished = fields.status !== "running";
        return {
            capturedLive: live,
            storedTranscript: null,
            recovered: 0,
            possibleDuplicates: 0,
            rebuilt: false,
            reason: null,
            finishedAt: finished ? isoNow(this.deps.runtimes.get(incidentId).scheduler) : null,
            ...fields,
        };
    }

    private finish(incidentId: string, summary: ReconciliationSummary): void {
        if (!this.deps.store.getIncident(incidentId)) return;
        this.publish(incidentId, summary);
        this.deps.hooks?.reconciliationFinished(incidentId, summary);
    }

    private publish(incidentId: string, summary: ReconciliationSummary): void {
        if (!this.deps.store.getIncident(incidentId)) return;
        this.deps.store.saveReconciliation(incidentId, summary);
        this.deps.bus.publish(incidentId, { type: "reconciliation", reconciliation: summary });
    }

    private activity(incidentId: string, level: "info" | "warn", message: string): void {
        if (!this.deps.store.getIncident(incidentId)) return;
        const item = this.deps.store.addActivity({ incidentId, level, source: "recall", message });
        this.deps.bus.publish(incidentId, { type: "activity", item });
    }
}
