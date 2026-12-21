import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
    ApiErrorSchema,
    CapabilitiesSchema,
    IncidentSnapshotSchema,
    StreamEventSchema,
    type StreamEvent,
} from "../src/shared/api";
import { IncidentSchema } from "../src/shared/domain";
import { createApiApp } from "../src/server/http/api";
import { makeServer, postWebhook, seedIncident, transcriptEvent } from "./helpers";

describe("dashboard API", () => {
    it("reports capabilities without exposing any secret", async () => {
        const server = makeServer();
        const response = await request(server.apiApp).get("/api/health");

        expect(response.status).toBe(200);
        expect(CapabilitiesSchema.parse(response.body)).toEqual({
            live: { enabled: true, reason: null, region: "us-west-2" },
            llm: { mode: "none", model: null, reason: "not configured in tests" },
            outputs: {
                slack: { configured: false, label: null },
                discord: { configured: false, label: null },
                replaySendsOutputs: false,
            },
        });
        expect(JSON.stringify(response.body)).not.toContain("test-api-key");
    });

    it("names the missing settings when live mode is off, and refuses to create a live incident", async () => {
        const server = makeServer({ env: {} });
        const health = await request(server.apiApp).get("/api/health");
        expect(health.body.live.reason).toMatch(/RECALL_API_KEY/);

        const response = await request(server.apiApp)
            .post("/api/incidents")
            .send({ title: "Checkout errors", meetingUrl: "https://meet.google.com/abc-defg-hij" });
        expect(response.status).toBe(409);
        expect(ApiErrorSchema.parse(response.body).error.code).toBe("live_disabled");
    });

    it("creates an incident, lists it, and sends the bot", async () => {
        const server = makeServer();
        server.recall.respond({ status: 201, body: { id: "bot_1" } });

        const created = await request(server.apiApp).post("/api/incidents").send({
            title: "Checkout errors",
            meetingUrl: "https://meet.google.com/abc-defg-hij",
            severity: "SEV2",
        });
        expect(created.status).toBe(201);
        const incident = IncidentSchema.parse(created.body);
        expect(incident.state).toBe("requesting");
        expect(incident.autoCatchup).toBe(true);

        await server.settle();
        const list = await request(server.apiApp).get("/api/incidents");
        expect(list.body.map((i: { id: string; botId: string }) => [i.id, i.botId])).toEqual([
            [incident.id, "bot_1"],
        ]);
    });

    it("validates request bodies with the shared schemas", async () => {
        const server = makeServer();
        const response = await request(server.apiApp)
            .post("/api/incidents")
            .send({ title: "", meetingUrl: "not a url" });

        expect(response.status).toBe(400);
        const error = ApiErrorSchema.parse(response.body).error;
        expect(error.code).toBe("invalid_request");
        expect(error.message).toMatch(/title/);
        expect(error.message).toMatch(/meetingUrl/);
    });

    it("returns a snapshot that matches the shared schema", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", text: "error rate is up" }),
        );
        await server.settle();

        const response = await request(server.apiApp).get(`/api/incidents/${incident.id}`);
        expect(response.status).toBe(200);
        const snapshot = IncidentSnapshotSchema.parse(response.body);
        expect(snapshot.utterances.map((u) => u.id)).toEqual(["U1"]);
        expect(snapshot.analysis).toEqual({ cursorSeq: 0, lastSeq: 1, revision: 0, error: null });

        const missing = await request(server.apiApp).get("/api/incidents/inc_missing");
        expect(missing.status).toBe(404);
        expect(ApiErrorSchema.parse(missing.body).error.code).toBe("not_found");
    });

    it("updates settings and publishes the change", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        const events: StreamEvent[] = [];
        server.bus.subscribe(incident.id, (e) => events.push(e));

        const response = await request(server.apiApp)
            .patch(`/api/incidents/${incident.id}`)
            .send({ autoCatchup: false });

        expect(response.body.autoCatchup).toBe(false);
        expect(events).toEqual([{ type: "incident", incident: response.body }]);
    });

    it("answers 501 for actions that are not wired, and calls them once they are", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        // createServer wires all three; unwire them to check the 501 path.
        delete server.manual.startReplay;
        delete server.manual.sendCatchup;
        delete server.manual.regeneratePostmortem;

        for (const [method, path] of [
            ["post", "/api/replay"],
            ["post", `/api/incidents/${incident.id}/catchup`],
            ["post", `/api/incidents/${incident.id}/postmortem`],
        ] as const) {
            const response = await request(server.apiApp)[method](path).send({});
            expect(response.status).toBe(501);
            expect(ApiErrorSchema.parse(response.body).error.code).toBe("not_implemented");
        }

        server.manual.startReplay = (speed) =>
            server.store.updateIncident(incident.id, { title: `replay at ${speed}x` });
        const replay = await request(server.apiApp).post("/api/replay").send({});
        expect(replay.status).toBe(201);
        expect(replay.body.title).toBe("replay at 3x");
    });

    it("refuses to delete an incident mid-capture, and deletes it afterwards", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        await postWebhook(server, "realtime", transcriptEvent({ botId: "bot_1", text: "hello" }));
        await server.settle();

        const refused = await request(server.apiApp)
            .delete(`/api/incidents/${incident.id}`)
            .send({});
        expect(refused.status).toBe(409);

        server.store.updateIncident(incident.id, { state: "completed" });
        const deleted = await request(server.apiApp)
            .delete(`/api/incidents/${incident.id}`)
            .send({});
        expect(deleted.status).toBe(204);
        expect(server.store.getIncident(incident.id)).toBeNull();
        const leftovers = server.db
            .prepare(
                "SELECT (SELECT COUNT(*) FROM utterances) + (SELECT COUNT(*) FROM webhook_events) AS n",
            )
            .get() as { n: number };
        expect(leftovers.n).toBe(0);
    });
});

describe("local-only guard", () => {
    it("answers the dashboard on any local host name and port", async () => {
        const server = makeServer();
        for (const host of ["localhost:5173", "127.0.0.1:4001", "[::1]:4001", "localhost"]) {
            const response = await request(server.apiApp).get("/api/health").set("Host", host);
            expect(response.status).toBe(200);
        }
    });

    it("refuses a foreign Host header, as sent after DNS rebinding", async () => {
        const server = makeServer();
        for (const host of [
            "attacker.example:4001",
            "localhost.attacker.example",
            "127.0.0.1.nip.io",
        ]) {
            const response = await request(server.apiApp).get("/api/incidents").set("Host", host);
            expect(response.status).toBe(403);
            expect(ApiErrorSchema.parse(response.body).error.code).toBe("forbidden");
        }
    });

    it("accepts JSON writes from the dashboard, with or without a body", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        const origin = "http://localhost:5173";

        const patched = await request(server.apiApp)
            .patch(`/api/incidents/${incident.id}`)
            .set("Origin", origin)
            .send({ autoCatchup: false });
        expect(patched.status).toBe(200);

        server.store.updateIncident(incident.id, { state: "completed" });
        const deleted = await request(server.apiApp)
            .delete(`/api/incidents/${incident.id}`)
            .set("Origin", origin)
            .set("Content-Type", "application/json");
        expect(deleted.status).toBe(204);
    });

    it("refuses writes that are not JSON, which a page could send without a preflight", async () => {
        const server = makeServer();
        for (const type of [
            "text/plain",
            "application/x-www-form-urlencoded",
            "multipart/form-data",
        ]) {
            const response = await request(server.apiApp)
                .post("/api/replay")
                .set("Content-Type", type)
                .send("x");
            expect(response.status).toBe(415);
        }
        const bodyless = await request(server.apiApp).post("/api/replay");
        expect(bodyless.status).toBe(415);
        expect(server.store.listIncidents()).toEqual([]);
    });

    it("refuses writes from another origin", async () => {
        const server = makeServer();
        for (const origin of ["https://evil.example", "null", "http://localhost.evil.example"]) {
            const response = await request(server.apiApp)
                .post("/api/replay")
                .set("Origin", origin)
                .send({});
            expect(response.status).toBe(403);
        }
        expect(server.store.listIncidents()).toEqual([]);
    });
});

describe("built dashboard", () => {
    it("serves index.html for client routes but keeps /api answering JSON", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scribe-dashboard-"));
        fs.writeFileSync(
            path.join(dir, "index.html"),
            "<!doctype html><title>Incident Scribe</title>",
        );
        const server = makeServer();
        const app = createApiApp({
            store: server.store,
            bus: server.bus,
            lifecycle: server.lifecycle,
            incidentDeleted: () => {},
            capabilities: () => ({
                live: { enabled: false, reason: null, region: null },
                llm: { mode: "none", model: null, reason: null },
            }),
            dashboardDir: dir,
        });

        const page = await request(app).get("/incidents/inc_123");
        expect(page.status).toBe(200);
        expect(page.text).toContain("Incident Scribe");
        const api = await request(app).get("/api/nope");
        expect(api.status).toBe(404);
        expect(ApiErrorSchema.parse(api.body).error.code).toBe("not_found");
        fs.rmSync(dir, { recursive: true, force: true });
    });
});

describe("live stream (SSE)", () => {
    it("sends headers at once, then each change as an unnamed data message", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        const listener = server.apiApp.listen(0, "127.0.0.1");
        await new Promise((resolve) => listener.once("listening", resolve));
        const { port } = listener.address() as AddressInfo;

        try {
            const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
                http.get(
                    `http://127.0.0.1:${port}/api/incidents/${incident.id}/stream`,
                    resolve,
                ).on("error", reject);
            });
            expect(response.statusCode).toBe(200);
            expect(response.headers["content-type"]).toBe("text/event-stream");
            expect(response.headers["cache-control"]).toMatch(/no-cache/);

            const received: StreamEvent[] = [];
            let buffer = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
                buffer += chunk;
                let end: number;
                while ((end = buffer.indexOf("\n\n")) >= 0) {
                    const message = buffer.slice(0, end);
                    buffer = buffer.slice(end + 2);
                    expect(message).not.toMatch(/^event:/m);
                    const data = message.split("\n").find((line) => line.startsWith("data: "));
                    if (data) received.push(StreamEventSchema.parse(JSON.parse(data.slice(6))));
                }
            });

            await postWebhook(
                server,
                "realtime",
                transcriptEvent({ botId: "bot_1", text: "rollback started" }),
            );
            await server.settle();
            await waitFor(() => received.length >= 2);

            expect(received.map((e) => e.type)).toEqual(["utterance", "analysis"]);
            response.destroy();
        } finally {
            listener.closeAllConnections();
            await new Promise((resolve) => listener.close(resolve));
        }
    });

    it("answers 404 for an unknown incident", async () => {
        const server = makeServer();
        const response = await request(server.apiApp).get("/api/incidents/inc_missing/stream");
        expect(response.status).toBe(404);
    });
});

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
    const start = Date.now();
    while (!condition()) {
        if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}
