import { Router } from "express";
import { OutputActionError, type OutputService } from "../outputs/service";
import { toDeliverySummary } from "../store/outputDeliveries";
import { ApiHttpError } from "./errors";

/**
 * Slack and Discord delivery routes (listed in src/shared/api.ts). Responses
 * carry delivery status only: never a webhook URL or the posted body.
 */
export function createOutputsRouter(outputs: OutputService): Router {
    const router = Router();

    router.get("/api/incidents/:id/outputs", (req, res) => {
        res.json(outputs.list(String(req.params.id)).map(toDeliverySummary));
    });

    // "Post postmortem again": the latest revision, once per revision and target.
    router.post("/api/incidents/:id/outputs/postmortem", (req, res) => {
        const deliveries = action(() => outputs.postPostmortemAgain(String(req.params.id)));
        res.status(202).json(deliveries.map(toDeliverySummary));
    });

    // "Send again" for a failed or ambiguous delivery. May duplicate an
    // ambiguous one that did arrive; the dashboard says so.
    router.post("/api/output-deliveries/:deliveryId/resend", (req, res) => {
        const id = Number(req.params.deliveryId);
        if (!Number.isInteger(id)) throw new ApiHttpError(404, "not_found", "Delivery not found.");
        res.status(202).json(toDeliverySummary(action(() => outputs.sendAgain(id))));
    });

    return router;
}

function action<T>(run: () => T): T {
    try {
        return run();
    } catch (error) {
        if (error instanceof OutputActionError) {
            throw new ApiHttpError(
                error.code === "not_found" ? 404 : 409,
                error.code,
                error.message,
            );
        }
        throw error;
    }
}
