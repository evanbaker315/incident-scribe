import fs from "node:fs";
import path from "node:path";
import express, { type Express, type Request, type RequestHandler, type Router } from "express";
import {
    type Capabilities,
    CreateIncidentRequestSchema,
    StartReplayRequestSchema,
    UpdateIncidentRequestSchema,
} from "../../shared/api";
import type { ChatMessage, Incident, Postmortem } from "../../shared/domain";
import { ACTIVE_CAPTURE_STATES, type BotLifecycle } from "../incidents/lifecycle";
import type { IncidentBus } from "../lib/bus";
import type { SqliteIncidentStore } from "../store/incidentStore";
import { ApiHttpError, errorHandler, sendError } from "./errors";
import { streamIncident } from "./sse";

/**
 * The local dashboard API (routes listed in src/shared/api.ts).
 *
 * It listens on 127.0.0.1 only and has no authentication, which is why it is
 * a separate listener from the webhook port that a tunnel exposes.
 */

/**
 * Actions implemented by other parts of the workflow (replay, catch-up,
 * postmortem). Each is optional: a route whose action is not wired yet
 * answers 501. Throw ApiHttpError from an implementation to choose the
 * status and message the dashboard shows.
 */
export interface ManualActions {
    /** Start a simulated incident. */
    startReplay(speed: number): Incident | Promise<Incident>;
    /** Post a catch-up briefing to meeting chat now. */
    sendCatchup(incidentId: string): ChatMessage | Promise<ChatMessage>;
    /** Generate a new postmortem revision (also when none exists yet). */
    regeneratePostmortem(incidentId: string): Postmortem | Promise<Postmortem>;
}

export interface ApiDeps {
    store: SqliteIncidentStore;
    bus: IncidentBus;
    lifecycle: BotLifecycle;
    /** Releases per-incident work and state after a delete. */
    incidentDeleted: (incidentId: string) => void;
    capabilities: () => Capabilities;
    manual?: Partial<ManualActions>;
    /** Built dashboard (dist/web). Served when it contains index.html. */
    dashboardDir?: string | null;
    /**
     * Routes added by features in their own files. Mounted ahead of the
     * shared JSON parser, so a route that accepts JSON parses its own body
     * (and can choose its own size limit).
     */
    routers?: Router[];
}

export function createApiApp(deps: ApiDeps): Express {
    const { store, bus, lifecycle, manual = {} } = deps;
    const app = express();
    app.disable("x-powered-by");
    app.use(localRequestsOnly);
    for (const router of deps.routers ?? []) app.use(router);
    app.use("/api", express.json({ limit: "100kb" }));

    app.get("/api/health", (_req, res) => {
        res.json(deps.capabilities());
    });

    app.get("/api/incidents", (_req, res) => {
        res.json(store.listIncidents());
    });

    // Creates a live incident and sends the bot. Responds as soon as the
    // request to Recall has started; progress arrives over the stream.
    app.post("/api/incidents", (req, res) => {
        const body = CreateIncidentRequestSchema.parse(req.body ?? {});
        res.status(201).json(lifecycle.createLiveIncident(body));
    });

    app.post("/api/replay", async (req, res) => {
        const { speed } = StartReplayRequestSchema.parse(req.body ?? {});
        if (!manual.startReplay) throw notWired("Replay");
        res.status(201).json(await manual.startReplay(speed));
    });

    app.get("/api/incidents/:id", (req, res) => {
        const snapshot = store.getSnapshot(idParam(req));
        if (!snapshot) throw notFound();
        res.json(snapshot);
    });

    app.get("/api/incidents/:id/stream", (req, res) => {
        const id = idParam(req);
        if (!store.getIncident(id)) throw notFound();
        streamIncident(bus, id, req, res);
    });

    app.patch("/api/incidents/:id", (req, res) => {
        const id = idParam(req);
        const patch = UpdateIncidentRequestSchema.parse(req.body ?? {});
        if (!store.getIncident(id)) throw notFound();
        const incident = store.updateIncident(id, patch);
        bus.publish(id, { type: "incident", incident });
        res.json(incident);
    });

    app.post("/api/incidents/:id/stop", (req, res) => {
        res.json(lifecycle.stop(idParam(req)));
    });

    app.post("/api/incidents/:id/catchup", async (req, res) => {
        const id = idParam(req);
        if (!store.getIncident(id)) throw notFound();
        if (!manual.sendCatchup) throw notWired("Catch-up");
        res.json(await manual.sendCatchup(id));
    });

    app.post("/api/incidents/:id/postmortem", async (req, res) => {
        const id = idParam(req);
        if (!store.getIncident(id)) throw notFound();
        if (!manual.regeneratePostmortem) throw notWired("Postmortem generation");
        res.json(await manual.regeneratePostmortem(id));
    });

    app.delete("/api/incidents/:id", (req, res) => {
        const id = idParam(req);
        const incident = store.getIncident(id);
        if (!incident) throw notFound();
        // Deleting mid-capture would leave a bot transcribing into nothing.
        if (ACTIVE_CAPTURE_STATES.includes(incident.state) || incident.state === "finalizing") {
            throw new ApiHttpError(
                409,
                "conflict",
                `The incident is still ${incident.state.replaceAll("_", " ")}. Stop capture and let it finish before deleting.`,
            );
        }
        store.deleteIncident(id);
        deps.incidentDeleted(id);
        res.status(204).end();
    });

    app.use("/api", (_req, res) => {
        sendError(res, 404, "not_found", "No such API route.");
    });

    if (deps.dashboardDir) serveDashboard(app, deps.dashboardDir);

    app.use(errorHandler);
    return app;
}

/**
 * Listening on 127.0.0.1 keeps other machines out, but not web pages open in
 * the user's own browser:
 *
 * - DNS rebinding points an attacker's host name at 127.0.0.1, so the browser
 *   treats this API as that site's own. The Host header still carries the
 *   attacker's name, so only local names are accepted.
 * - Any page can send a cross-origin POST without asking first, as long as it
 *   looks like a form or plain text. Requiring JSON for every write makes the
 *   browser ask first (a CORS preflight), which this server never approves.
 *   An Origin header, when present, must be local too.
 *
 * The Vite dev server forwards requests with the browser's Host and Origin
 * (localhost:5173), which pass.
 */
const localRequestsOnly: RequestHandler = (req, res, next) => {
    if (!isLocalHost(req.headers.host)) {
        return sendError(res, 403, "forbidden", "This API only answers requests to localhost.");
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
        const contentType = (req.headers["content-type"] ?? "").split(";")[0].trim();
        if (contentType.toLowerCase() !== "application/json") {
            return sendError(
                res,
                415,
                "unsupported_media_type",
                "Send writes as application/json.",
            );
        }
        const origin = req.headers.origin;
        if (origin !== undefined && !isLocalOrigin(origin)) {
            return sendError(res, 403, "forbidden", "Cross-origin requests are not allowed.");
        }
    }
    next();
};

/** A Host header such as "localhost:5173": a loopback name, any port. */
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export function isLocalHost(host: string | undefined): boolean {
    return host !== undefined && LOCAL_HOST.test(host);
}

/** An Origin header such as "http://localhost:5173". */
function isLocalOrigin(origin: string): boolean {
    if (!URL.canParse(origin)) return false;
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && isLocalHost(url.host);
}

/** Serves the built dashboard, with index.html for client-side routes. */
function serveDashboard(app: Express, dir: string): void {
    const index = path.join(dir, "index.html");
    if (!fs.existsSync(index)) return;
    app.use(express.static(dir));
    app.use((req, res, next) => {
        if (req.method !== "GET") return next();
        res.sendFile(index);
    });
}

function notWired(feature: string): ApiHttpError {
    return new ApiHttpError(501, "not_implemented", `${feature} is not available in this build.`);
}

function idParam(req: Request): string {
    return String(req.params.id);
}

function notFound(): ApiHttpError {
    return new ApiHttpError(404, "not_found", "Incident not found.");
}
