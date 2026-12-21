import request from "supertest";
import { describe, expect, it } from "vitest";
import {
    EventTraceSchema,
    GlobalDiagnosticsSchema,
    IncidentDiagnosticsSchema,
    WebhookPayloadSchema,
} from "../src/shared/api";
import { latencyStats, percentile } from "../src/server/diagnostics/diagnostics";
import { MockLlmProvider } from "../src/server/llm/mock";
import {
    API_KEY,
    makeServer,
    postWebhook,
    seedIncident,
    statusEvent,
    transcriptEvent,
    webhookId,
} from "./helpers";

const SPOKEN = "the error rate is at thirty five percent now";

/** A live incident with a model, and one finalized utterance that ended 2.7 s before it arrived. */
async function incidentWithOneUtterance() {
    const server = makeServer({ llm: new MockLlmProvider() });
    const incident = seedIncident(server, "bot_1");
    const id = webhookId();
    // Speech starts 5 s before NOW_MS (when the webhook arrives). Nine words,
    // 0.3 s apart and 0.2 s long, end 2.6 s later: 2.4 s before arrival.
    await postWebhook(
        server,
        "realtime",
        transcriptEvent({ botId: "bot_1", text: SPOKEN, offsetSec: -5 }),
        {
            id,
        },
    );
    await server.settle();
    return { server, incident, id };
}

async function getTrace(server: ReturnType<typeof makeServer>, id: string) {
    const response = await request(server.apiApp).get(`/api/webhook-events/${id}/trace`);
    expect(response.status).toBe(200);
    return EventTraceSchema.parse(response.body);
}

describe("event trace", () => {
    it("follows a transcript event from signature to citation", async () => {
        const { server, id } = await incidentWithOneUtterance();

        const trace = await getTrace(server, id);
        expect(trace.event).toBe("transcript.data");
        expect(trace.steps).toEqual([
            { label: "Signature verified", ok: true, detail: "/webhooks/recall/realtime" },
            { label: "Stored", ok: true, detail: "pending → processed, 1 attempt" },
            { label: "Normalized", ok: true, detail: "finalized utterance, A.R." },
            { label: "Added as U1", ok: true, detail: "speech end → received: 2.4 s" },
            {
                label: "Analyzed in batch #1",
                ok: true,
                detail: "live, revision 1, mock-heuristics, 0.0 s",
            },
            { label: "Cited by timeline T1", ok: true, detail: null },
        ]);
        // Screen-share safe: no name, no transcript text.
        expect(JSON.stringify(trace)).not.toMatch(/Alex|Rivera|thirty five/);
    });

    it("records the batch's utterance IDs, revision, kind and model call, without prompt text", async () => {
        const { server, incident } = await incidentWithOneUtterance();

        expect(server.diagnostics.listBatches(incident.id)).toEqual([
            expect.objectContaining({
                batch: 1,
                kind: "live",
                analysisRevision: 1,
                utteranceIds: ["U1"],
                modelCallId: 1,
            }),
        ]);
        const rows = server.db.prepare("SELECT * FROM model_calls").all();
        expect(rows).toEqual([
            expect.objectContaining({
                id: 1,
                incident_id: incident.id,
                purpose: "analyze",
                model: "mock-heuristics",
                outcome: "ok",
            }),
        ]);
        expect(JSON.stringify(rows)).not.toContain("thirty five");
    });

    it("shows why an event was not matched", async () => {
        const server = makeServer();
        const id = webhookId();
        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_unknown", text: "hello" }),
            {
                id,
            },
        );
        await server.settle();

        const trace = await getTrace(server, id);
        expect(trace.steps.slice(1, 3)).toEqual([
            { label: "Stored", ok: true, detail: "pending → unmatched" },
            {
                label: "Matched to an incident",
                ok: false,
                detail: "No incident has bot bot_unknown",
            },
        ]);
    });

    it("shows the state change a lifecycle webhook applied", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        server.store.updateIncident(incident.id, { state: "joining" });
        const id = webhookId();
        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "in_waiting_room", atSec: 2 }),
            {
                id,
            },
        );
        await server.settle();

        const trace = await getTrace(server, id);
        expect(trace.steps.at(-1)).toEqual({
            label: "Applied to the incident",
            ok: true,
            detail: "joining → waiting_room",
        });
        const diagnostics = await request(server.apiApp).get(
            `/api/incidents/${incident.id}/diagnostics`,
        );
        expect(IncidentDiagnosticsSchema.parse(diagnostics.body).recallStatusHistory).toEqual([
            { code: "in_waiting_room", subCode: null, at: "2026-03-04T10:00:02.000Z" },
        ]);
    });

    it("still renders when the payload has expired, with or without the expiry column", async () => {
        const { server, id } = await incidentWithOneUtterance();
        // What retention cleanup does, on a database without body_expired_at.
        server.db.prepare(`UPDATE webhook_events SET body = '{"expired":true}'`).run();

        const trace = await getTrace(server, id);
        expect(trace.steps[2]).toEqual({
            label: "Normalized",
            ok: null,
            detail: "payload expired; the rest comes from stored records",
        });
        expect(trace.steps.map((s) => s.label)).toContain("Added as U1");
        expect(trace.steps.map((s) => s.label)).toContain("Cited by timeline T1");

        const payload = await request(server.apiApp).get(
            `/api/webhook-events/${id}/payload?reveal=1`,
        );
        expect(WebhookPayloadSchema.parse(payload.body)).toMatchObject({
            expired: true,
            body: null,
        });

        // And on a database that has the column.
        server.db.exec("ALTER TABLE webhook_events ADD COLUMN body_expired_at TEXT");
        server.db.prepare("UPDATE webhook_events SET body = '{}', body_expired_at = 'x'").run();
        const summary = await request(server.apiApp).get("/api/diagnostics");
        expect(GlobalDiagnosticsSchema.parse(summary.body).webhooks[0]?.payloadExpired).toBe(true);
    });
});

describe("raw payload reveal", () => {
    it("is redacted by default and raw only with reveal=1", async () => {
        const { server, id } = await incidentWithOneUtterance();

        for (const query of ["", "?reveal=true", "?reveal=0"]) {
            const redacted = await request(server.apiApp).get(
                `/api/webhook-events/${id}/payload${query}`,
            );
            const body = WebhookPayloadSchema.parse(redacted.body);
            expect(body.redacted).toBe(true);
            expect(JSON.stringify(body.body)).not.toMatch(/Alex|thirty five/);
            expect(JSON.stringify(body.body)).toContain('"words":"[9 words]"');
            expect(JSON.stringify(body.body)).toContain('"name":"A.R."');
        }

        const revealed = await request(server.apiApp).get(
            `/api/webhook-events/${id}/payload?reveal=1`,
        );
        expect(revealed.headers["cache-control"]).toBe("no-store");
        const raw = WebhookPayloadSchema.parse(revealed.body);
        expect(raw.redacted).toBe(false);
        expect(JSON.stringify(raw.body)).toContain("Alex Rivera");
    });

    it("refuses a request that is not addressed to a local host", async () => {
        const { server, id } = await incidentWithOneUtterance();
        for (const host of ["scribe.example.test", "localhost.attacker.example"]) {
            const response = await request(server.apiApp)
                .get(`/api/webhook-events/${id}/payload?reveal=1`)
                .set("Host", host);
            expect(response.status).toBe(403);
            expect(response.text).not.toContain("Alex");
        }
    });
});

describe("incident and global diagnostics", () => {
    it("computes speech-to-webhook latency and a Create Bot command with placeholders", async () => {
        const { server, incident } = await incidentWithOneUtterance();
        const response = await request(server.apiApp).get(
            `/api/incidents/${incident.id}/diagnostics`,
        );
        const diagnostics = IncidentDiagnosticsSchema.parse(response.body);

        expect(diagnostics.latency).toEqual({ samples: 1, p50Ms: 2400, p95Ms: 2400 });
        expect(diagnostics.webhooks).toHaveLength(1);
        expect(diagnostics.modelCalls.map((c) => c.purpose)).toEqual(["analyze"]);

        const curl = diagnostics.createBotCurl ?? "";
        expect(curl).toContain('-H "Authorization: $RECALL_API_KEY"');
        expect(curl).toContain('"meeting_url": "$MEETING_URL"');
        expect(curl).toContain('"url": "$PUBLIC_URL/webhooks/recall/realtime"');
        expect(curl).toContain(`"incident_id": "${incident.id}"`);
        expect(curl).not.toContain(API_KEY);
        expect(curl).not.toContain("meet.google.com");
        expect(curl).not.toContain("scribe.example.test");
    });

    it("counts signature rejections per route", async () => {
        const server = makeServer();
        const wrong = `whsec_${Buffer.from("not-the-workspace-secret-at-all!").toString("base64")}`;
        const body = statusEvent({ botId: "bot_1", code: "joining_call", atSec: 1 });
        await postWebhook(server, "realtime", body, { secret: wrong });
        await postWebhook(server, "realtime", body, { secret: wrong });
        await postWebhook(server, "status", body, { secret: wrong });
        await postWebhook(server, "status", body);
        await server.settle();

        const response = await request(server.apiApp).get("/api/diagnostics");
        const global = GlobalDiagnosticsSchema.parse(response.body);
        expect(global.signatureRejections).toEqual({ realtime: 2, status: 1 });
        expect(global.unmatchedCount).toBe(1);
        expect(global.webhooks).toHaveLength(1);
    });

    it("answers 404 for unknown incidents and events", async () => {
        const server = makeServer();
        expect((await request(server.apiApp).get("/api/incidents/nope/diagnostics")).status).toBe(
            404,
        );
        expect((await request(server.apiApp).get("/api/webhook-events/nope/trace")).status).toBe(
            404,
        );
        expect((await request(server.apiApp).get("/api/webhook-events/nope/payload")).status).toBe(
            404,
        );
    });
});

describe("latency percentiles", () => {
    it("uses nearest rank", () => {
        const values = [900, 1100, 1000, 3000, 1200, 1300, 1400, 1500, 1600, 1700];
        expect(percentile(values, 50)).toBe(1300);
        expect(percentile(values, 95)).toBe(3000);
        expect(latencyStats([])).toEqual({ samples: 0, p50Ms: null, p95Ms: null });
    });
});

describe("simulated incident", () => {
    it("records the mock model's calls and every analysis batch", async () => {
        const server = makeServer();
        const incident = await server.replay.runToCompletion();
        const diagnostics = IncidentDiagnosticsSchema.parse(
            (await request(server.apiApp).get(`/api/incidents/${incident.id}/diagnostics`)).body,
        );

        expect(diagnostics.webhooks).toEqual([]); // replay never goes through the webhook port
        expect(diagnostics.createBotCurl).toBeNull();
        const purposes = new Set(diagnostics.modelCalls.map((c) => c.purpose));
        expect(purposes).toEqual(new Set(["analyze", "narrative"]));

        // Every utterance is in exactly one live batch.
        const batched = server.diagnostics.listBatches(incident.id).flatMap((b) => b.utteranceIds);
        const utterances = server.store.listUtterances(incident.id).map((u) => u.id);
        expect(batched).toEqual(utterances);
    });
});
