import express, { type Router } from "express";
import { EditPostmortemRequestSchema } from "../../shared/api";
import type { WorkflowHooks } from "../incidents/ports";
import type { IncidentBus } from "../lib/bus";
import type { SqliteIncidentStore } from "../store/incidentStore";
import { ApiHttpError } from "./errors";

/**
 * Editing the postmortem and reading its history (routes in src/shared/api.ts):
 *
 *   PUT /api/incidents/:id/postmortem    save a person's edit as a new revision
 *   GET /api/incidents/:id/postmortems   every revision, oldest first
 *
 * An edit names the revision it started from. If anything was saved since
 * (another edit, or a regenerated draft), the edit is refused with 409 so the
 * person can reload instead of silently overwriting it. Model drafts, in
 * turn, never replace an edit automatically: see incidents/finalize.ts.
 */

export interface PostmortemRouterDeps {
    store: SqliteIncidentStore;
    bus: IncidentBus;
    hooks: Pick<WorkflowHooks, "postmortemSaved">;
}

/** A postmortem can be longer than the API's default 100 kB body limit. */
const EDIT_BODY_LIMIT = "1mb";

export function createPostmortemRouter(deps: PostmortemRouterDeps): Router {
    const { store, bus, hooks } = deps;
    const router = express.Router();

    router.put(
        "/api/incidents/:id/postmortem",
        express.json({ limit: EDIT_BODY_LIMIT }),
        (req, res) => {
            const id = String(req.params.id);
            const edit = EditPostmortemRequestSchema.parse(req.body ?? {});
            if (!store.getIncident(id)) throw notFound();

            const result = store.saveEditedPostmortem(id, edit.markdown, edit.basedOnRevision);
            if (!result.saved) {
                throw new ApiHttpError(
                    409,
                    "stale_revision",
                    result.latest
                        ? `Revision ${result.latest.revision} was saved after the revision you edited (${edit.basedOnRevision}). Reload it, then apply your changes again.`
                        : "There is no postmortem draft to edit yet.",
                );
            }
            bus.publish(id, { type: "postmortem", postmortem: result.saved });
            hooks.postmortemSaved(id, result.saved);
            res.json(result.saved);
        },
    );

    router.get("/api/incidents/:id/postmortems", (req, res) => {
        const id = String(req.params.id);
        if (!store.getIncident(id)) throw notFound();
        res.json(store.listPostmortems(id));
    });

    return router;
}

function notFound(): ApiHttpError {
    return new ApiHttpError(404, "not_found", "Incident not found.");
}
