import express, { type Router } from "express";
import type { RecallMedia } from "../incidents/retention";
import { RecallApiError } from "../recall/client";
import { ApiHttpError } from "./errors";

/**
 * Routes for Recall-side retention, mounted on the local dashboard API.
 *
 *   POST /api/incidents/:id/recall-media/delete  -> { deletedAt }  ("Delete Recall media now")
 */
export function createRetentionRouter(deps: { media: RecallMedia }): Router {
    const router = express.Router();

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
