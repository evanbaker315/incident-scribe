import express, { type Request, type Router } from "express";
import type { Diagnostics } from "../diagnostics/diagnostics";
import { isLocalHost } from "./api";
import { ApiHttpError } from "./errors";

/**
 * Developer diagnostics routes (listed in src/shared/api.ts). Mounted on the
 * local API only, behind the same localhost guard as everything else there.
 *
 * Payloads are redacted by default. ?reveal=1 returns one raw payload, and
 * only to a request that is both addressed to a local host name and coming
 * from this machine, so it is never the default view and never reachable
 * through a proxy or tunnel by accident.
 */
export function createDiagnosticsRouter(diagnostics: Diagnostics): Router {
    const router = express.Router();

    router.get("/api/diagnostics", (_req, res) => {
        res.json(diagnostics.global());
    });

    router.get("/api/incidents/:id/diagnostics", (req, res) => {
        const result = diagnostics.forIncident(String(req.params.id));
        if (!result) throw new ApiHttpError(404, "not_found", "Incident not found.");
        res.json(result);
    });

    router.get("/api/webhook-events/:webhookId/trace", (req, res) => {
        const trace = diagnostics.trace(String(req.params.webhookId));
        if (!trace) throw webhookNotFound();
        res.json(trace);
    });

    router.get("/api/webhook-events/:webhookId/payload", (req, res) => {
        const reveal = req.query.reveal === "1";
        if (reveal && !isLocalRequest(req)) {
            throw new ApiHttpError(403, "forbidden", "Raw payloads can only be revealed locally.");
        }
        const payload = diagnostics.payload(String(req.params.webhookId), reveal);
        if (!payload) throw webhookNotFound();
        // A revealed payload may hold names and transcript text: keep it out of caches.
        res.set("Cache-Control", "no-store");
        res.json(payload);
    });

    return router;
}

/** Local Host header and a loopback peer address. */
function isLocalRequest(req: Request): boolean {
    const peer = req.socket.remoteAddress ?? "";
    const loopback = peer === "::1" || peer.startsWith("127.") || peer.startsWith("::ffff:127.");
    return loopback && isLocalHost(req.headers.host);
}

function webhookNotFound(): ApiHttpError {
    return new ApiHttpError(404, "not_found", "Webhook event not found.");
}
