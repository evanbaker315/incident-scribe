import express, { type Router } from "express";
import type { ReconciliationSummary } from "../../shared/api";
import type { RecallMedia } from "../incidents/retention";
import type { SqliteIncidentStore } from "../store/incidentStore";
import { RecallApiError } from "../recall/client";
import { ApiHttpError } from "./errors";

/**
 * Routes for Recall-side retention, mounted on the local dashboard API.
 *
 *   POST /api/incidents/:id/recall-media/delete  -> { deletedAt }  ("Delete Recall media now")
 *   GET  /api/incidents/:id/reconciliation       -> ReconciliationSummary (status "not_run" before any)
 */
export function createRetentionRouter(deps: {
    store: SqliteIncidentStore;
    media: RecallMedia;
}): Router {
    const router = express.Router();

    router.get("/api/incidents/:id/reconciliation", (req, res) => {
        const id = String(req.params.id);
        if (!deps.store.getIncident(id)) {
            throw new ApiHttpError(404, "not_found", "Incident not found.");
        }
        const notRun: ReconciliationSummary = {
            status: "not_run",
            capturedLive: deps.store.listUtterances(id).length,
            storedTranscript: null,
            recovered: 0,
            possibleDuplicates: 0,
            rebuilt: false,
            reason: null,
            finishedAt: null,
        };
        res.json(deps.store.getReconciliation(id) ?? notRun);
    });

    router.post("/api/incidents/:id/recall-media/delete", async (req, res) => {
        try {
            res.json(await deps.media.deleteMedia(String(req.params.id)));
        } catch (error) {
            // Recall's own message (never containing the API key) tells the
            // user what went wrong, e.g. the bot is not finished yet.
            if (error instanceof RecallApiError) {
                throw new ApiHttpError(502, "recall_error", error.message);
            }
            throw error;
        }
    });

    return router;
}
