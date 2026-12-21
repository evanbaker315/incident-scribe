import { isoNow } from "../lib/clock";
import type { IncidentBus } from "../lib/bus";
import type { RecallClient } from "../recall/client";
import type { SqliteIncidentStore } from "../store/incidentStore";
import { LifecycleError, recordActivity } from "./lifecycle";
import type { RuntimeRegistry } from "./ports";

/**
 * "Delete Recall media now": removes what Recall stored for an incident's bot
 * before its 24-hour retention runs out.
 *
 * Recording media (transcript, participant events, any audio or video) is
 * deleted for good, including Recall's backups. Bot metadata and the meeting
 * URL are not recording media and follow Recall's separate retention.
 * https://docs.recall.ai/docs/storage-and-playback
 *
 * Only finished incidents qualify: deleting during the call, or while the
 * post-call reconciliation is still reading Recall's stored transcript, would
 * remove the copy the app may still need. Zero-data-retention incidents have
 * nothing stored to delete.
 */

export interface RecallMediaDeps {
    store: SqliteIncidentStore;
    bus: IncidentBus;
    runtimes: RuntimeRegistry;
    /** null when live mode is not configured. */
    client: RecallClient | null;
    /** True while transcript reconciliation is reading Recall's copy. */
    isReconciling?: (incidentId: string) => boolean;
}

export class RecallMedia {
    constructor(private readonly deps: RecallMediaDeps) {}

    /** Throws LifecycleError when not allowed, or RecallApiError when Recall refuses. */
    async deleteMedia(incidentId: string): Promise<{ deletedAt: string }> {
        const { store, client, runtimes } = this.deps;
        const incident = store.getIncident(incidentId);
        if (!incident) throw new LifecycleError("not_found", "Incident not found.");
        if (incident.mode !== "live" || !incident.botId) {
            throw new LifecycleError("conflict", "This incident has no Recall bot.");
        }
        if (incident.retention === "none") {
            throw new LifecycleError(
                "conflict",
                "This incident used zero data retention, so Recall stored no recording media.",
            );
        }
        if (incident.state !== "completed" && incident.state !== "failed") {
            throw new LifecycleError(
                "conflict",
                "Wait until capture has finished and the postmortem is written before deleting Recall's copy.",
            );
        }
        if (this.deps.isReconciling?.(incidentId)) {
            throw new LifecycleError(
                "conflict",
                "Transcript reconciliation is still reading Recall's stored transcript. Try again when it finishes.",
            );
        }
        if (!client) {
            throw new LifecycleError(
                "live_disabled",
                "Live mode is not configured, so Recall cannot be asked to delete anything.",
            );
        }

        const scheduler = runtimes.get(incidentId).scheduler;
        try {
            await client.deleteBotMedia(incident.botId, { scheduler });
        } catch (error) {
            recordActivity(this.deps, {
                incidentId,
                level: "error",
                source: "recall",
                message: `Could not delete Recall's stored media: ${error instanceof Error ? error.message : String(error)}`,
            });
            throw error;
        }
        recordActivity(this.deps, {
            incidentId,
            level: "info",
            source: "recall",
            message:
                "Deleted the recording media Recall stored for this bot. This app's local copy is unchanged.",
        });
        return { deletedAt: isoNow(scheduler) };
    }
}
