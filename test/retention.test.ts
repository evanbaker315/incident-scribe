import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { ApiErrorSchema } from "../src/shared/api";
import { IncidentSchema } from "../src/shared/domain";
import { buildCreateBotRequest } from "../src/server/recall/client";
import { openDatabase } from "../src/server/store/db";
import { SqliteIncidentStore } from "../src/server/store/incidentStore";
import { API_KEY, makeServer, seedIncident } from "./helpers";

/**
 * Zero data retention (ZDR) and "Delete Recall media now".
 * https://docs.recall.ai/docs/zero-data-retention
 */

const INPUT = {
    meetingUrl: "https://meet.google.com/abc-defg-hij",
    incidentId: "inc_test1",
    botName: "Incident Scribe",
    publicUrl: "https://scribe.example.test",
};

function recordingConfig(body: unknown): Record<string, unknown> {
    return (body as { recording_config: Record<string, unknown> }).recording_config;
}

describe("Create Bot retention", () => {
    it("keeps media for 24 hours unless zero data retention is chosen", () => {
        expect(recordingConfig(buildCreateBotRequest(INPUT)).retention).toEqual({
            type: "timed",
            hours: 24,
        });
        expect(
            recordingConfig(buildCreateBotRequest({ ...INPUT, zeroDataRetention: false }))
                .retention,
        ).toEqual({ type: "timed", hours: 24 });
    });

    it("sends retention: null for zero data retention, never leaves it out", () => {
        const config = recordingConfig(
            buildCreateBotRequest({ ...INPUT, zeroDataRetention: true }),
        );
        // Omitting the field would apply Recall's default (keep forever).
        expect("retention" in config).toBe(true);
        expect(config.retention).toBeNull();
        // ZDR needs the low-latency English mode, which stays configured.
        expect(config.transcript).toEqual(
            expect.objectContaining({
                provider: {
                    recallai_streaming: { mode: "prioritize_low_latency", language_code: "en" },
                },
            }),
        );
    });

    it("stores the choice on the incident and sends it to Recall", async () => {
        const server = makeServer();
        server.recall.respond({ status: 201, body: { id: "bot_zdr" } });
        server.recall.respond({ status: 201, body: { id: "bot_timed" } });

        const zdr = await request(server.apiApp).post("/api/incidents").send({
            title: "Checkout errors",
            meetingUrl: "https://meet.google.com/abc-defg-hij",
            zeroDataRetention: true,
        });
        await server.settle();
        const timed = await request(server.apiApp).post("/api/incidents").send({
            title: "Login errors",
            meetingUrl: "https://meet.google.com/xyz-defg-hij",
        });
        await server.settle();

        expect(IncidentSchema.parse(zdr.body).retention).toBe("none");
        expect(IncidentSchema.parse(timed.body).retention).toBe("timed_24h");
        const [first, second] = server.recall.requests;
        expect(recordingConfig(first.body).retention).toBeNull();
        expect(recordingConfig(second.body).retention).toEqual({ type: "timed", hours: 24 });
        expect(server.store.getIncident(zdr.body.id)?.retention).toBe("none");
    });

    it("reads incidents from a database created before the retention column as 24-hour", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scribe-v1-"));
        const file = path.join(dir, "v1.db");
        try {
            // A v1 database: the base schema, without columns added since.
            const old = new Database(file);
            old.exec(
                fs.readFileSync(new URL("../src/server/store/schema.sql", import.meta.url), "utf8"),
            );
            old.prepare(
                `INSERT INTO incidents (id, title, mode, state, analysis_mode, created_at)
                 VALUES ('inc_old', 'Old incident', 'live', 'completed', 'none', '2026-01-01T00:00:00Z')`,
            ).run();
            old.close();

            const db = openDatabase(file);
            expect(new SqliteIncidentStore(db).getIncident("inc_old")?.retention).toBe("timed_24h");
            db.close();
            // Opening again does not try to add the column twice.
            openDatabase(file).close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("Delete Recall media now", () => {
    function finishedIncident(retention: "timed_24h" | "none" = "timed_24h") {
        const server = makeServer();
        const incident = seedIncident(server, "bot_42");
        server.store.updateIncident(incident.id, { state: "completed", retention });
        return { server, id: incident.id };
    }

    it("asks Recall to delete the bot's media and notes it in the activity list", async () => {
        const { server, id } = finishedIncident();
        server.recall.respond({ status: 200, body: { id: "bot_42" } });

        const response = await request(server.apiApp)
            .post(`/api/incidents/${id}/recall-media/delete`)
            .send({});

        expect(response.status).toBe(200);
        expect(typeof response.body.deletedAt).toBe("string");
        expect(server.recall.requests).toHaveLength(1);
        const [sent] = server.recall.requests;
        expect(sent.method).toBe("POST");
        expect(sent.url).toBe("https://us-west-2.recall.ai/api/v1/bot/bot_42/delete_media/");
        expect(sent.headers.authorization).toBe(API_KEY);
        expect(server.store.listActivity(id).map((a) => a.message)).toContainEqual(
            expect.stringContaining("Deleted the recording media Recall stored"),
        );
    });

    it("retries after a gateway error, since deleting twice is harmless", async () => {
        const { server, id } = finishedIncident();
        server.recall.respond({ status: 503 }, { status: 200, body: { id: "bot_42" } });

        const pending = request(server.apiApp)
            .post(`/api/incidents/${id}/recall-media/delete`)
            .send({})
            .then((r) => r);
        // The retry waits on the incident's (virtual) clock.
        for (let i = 0; i < 20 && server.recall.requests.length < 2; i++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            await server.scheduler.runAll();
        }
        const response = await pending;
        expect(response.status).toBe(200);
        expect(server.recall.requests).toHaveLength(2);
    });

    it("reports Recall's refusal as a 502 with Recall's message and no secret", async () => {
        const { server, id } = finishedIncident();
        server.recall.respond({
            status: 400,
            body: { code: "cannot_delete_media", detail: "Bot media cannot be deleted yet." },
        });

        const response = await request(server.apiApp)
            .post(`/api/incidents/${id}/recall-media/delete`)
            .send({});

        expect(response.status).toBe(502);
        const error = ApiErrorSchema.parse(response.body).error;
        expect(error.code).toBe("recall_error");
        expect(error.message).toContain("Bot media cannot be deleted yet.");
        expect(JSON.stringify(response.body)).not.toContain(API_KEY);
        expect(server.store.listActivity(id).map((a) => a.level)).toContain("error");
    });

    it("refuses without calling Recall for a ZDR incident, a live call, or an unknown incident", async () => {
        const zdr = finishedIncident("none");
        const zdrResponse = await request(zdr.server.apiApp)
            .post(`/api/incidents/${zdr.id}/recall-media/delete`)
            .send({});
        expect(zdrResponse.status).toBe(409);
        expect(zdrResponse.body.error.message).toContain("zero data retention");
        expect(zdr.server.recall.requests).toHaveLength(0);

        const live = makeServer();
        const recording = seedIncident(live, "bot_live");
        const liveResponse = await request(live.apiApp)
            .post(`/api/incidents/${recording.id}/recall-media/delete`)
            .send({});
        expect(liveResponse.status).toBe(409);
        expect(live.recall.requests).toHaveLength(0);

        const missing = await request(live.apiApp)
            .post("/api/incidents/inc_nope/recall-media/delete")
            .send({});
        expect(missing.status).toBe(404);
    });
});
