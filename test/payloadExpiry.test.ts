import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { normalizeRecallEvent } from "../src/server/recall/normalize";
import { openDatabase } from "../src/server/store/db";
import { PayloadExpiry } from "../src/server/store/payloadExpiry";
import { EXPIRED_BODY } from "../src/server/store/webhookEvents";
import {
    makeServer,
    NOW_MS,
    postWebhook,
    seedIncident,
    statusEvent,
    TEST_ENV,
    transcriptEvent,
    webhookId,
} from "./helpers";

/**
 * Old webhook bodies are replaced with {"expired":true}; rows are never
 * deleted, so deduplication and diagnostics keep working.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function countRows(server: ReturnType<typeof makeServer>, table: string): number {
    return (server.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/** One processed, one unmatched, one pending and one failed event, all received at NOW_MS. */
async function seeded() {
    const server = makeServer();
    const incident = seedIncident(server, "bot_1");
    const ids = { processed: webhookId(), unmatched: webhookId() };
    await postWebhook(
        server,
        "realtime",
        transcriptEvent({ botId: "bot_1", text: "we rolled back the deploy" }),
        { id: ids.processed },
    );
    await postWebhook(
        server,
        "status",
        statusEvent({ botId: "bot_other", code: "done", atSec: 1 }),
        {
            id: ids.unmatched,
        },
    );
    await server.settle();
    for (const [webhook, status] of [
        ["msg_pending", "pending"],
        ["msg_failed", "failed"],
    ] as const) {
        server.webhookEvents.insertPending({
            webhookId: webhook,
            route: "realtime",
            eventType: "transcript.data",
            botId: "bot_1",
            body: JSON.stringify({ event: "transcript.data" }),
            receivedAt: new Date(NOW_MS).toISOString(),
        });
        if (status === "failed") server.webhookEvents.markFailed(webhook, "boom", "x");
    }
    const expiryAt = (nowMs: number) =>
        new PayloadExpiry(
            server.webhookEvents,
            { unmatchedAfterHours: 24, processedAfterHours: 24 * 7 },
            () => nowMs,
        );
    return { server, incident, ids, expiryAt };
}

describe("webhook payload expiry", () => {
    it("expires unmatched bodies after a day and processed and failed ones after a week", async () => {
        const { server, ids, expiryAt } = await seeded();

        expect(expiryAt(NOW_MS + 2 * DAY).runOnce()).toBe(1);
        expect(server.webhookEvents.get(ids.unmatched)?.body).toBe(EXPIRED_BODY);
        expect(server.webhookEvents.get(ids.processed)?.body).not.toBe(EXPIRED_BODY);
        expect(server.webhookEvents.get("msg_failed")?.body).not.toBe(EXPIRED_BODY);

        expect(expiryAt(NOW_MS + 8 * DAY).runOnce()).toBe(2);
        for (const id of [ids.processed, "msg_failed"]) {
            expect(server.webhookEvents.get(id)?.body).toBe(EXPIRED_BODY);
            expect(server.webhookEvents.get(id)?.bodyExpiredAt).toBe(
                new Date(NOW_MS + 8 * DAY).toISOString(),
            );
        }
        // A failed event keeps its status and error for diagnostics.
        expect(server.webhookEvents.get("msg_failed")).toMatchObject({
            status: "failed",
            lastError: "boom",
        });

        // Pending events keep their bodies, however old: startup recovery needs them.
        expect(expiryAt(NOW_MS + 30 * DAY).runOnce()).toBe(0);
        expect(server.webhookEvents.get("msg_pending")?.body).not.toBe(EXPIRED_BODY);
        // An expired body is not expired again.
        expect(server.webhookEvents.get(ids.unmatched)?.bodyExpiredAt).toBe(
            new Date(NOW_MS + 2 * DAY).toISOString(),
        );
    });

    it("keeps every row, so a late retry is still recognized as a duplicate", async () => {
        const { server, incident, ids, expiryAt } = await seeded();
        expiryAt(NOW_MS + 8 * DAY).runOnce();
        expect(countRows(server, "webhook_events")).toBe(4);

        const retry = await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", text: "we rolled back the deploy" }),
            { id: ids.processed },
        );
        await server.settle();

        expect(retry.status).toBe(200);
        expect(countRows(server, "webhook_events")).toBe(4);
        expect(server.store.listUtterances(incident.id)).toHaveLength(1);
        expect(server.webhookEvents.get(ids.processed)?.status).toBe("processed");
    });

    it("never reprocesses an expired unmatched event when its bot is linked later", async () => {
        const { server, ids, expiryAt } = await seeded();
        expiryAt(NOW_MS + 2 * DAY).runOnce();

        const late = seedIncident(server, "bot_other", "Late bot");
        await server.inbox.reprocessUnmatched("bot_other");

        expect(server.webhookEvents.get(ids.unmatched)?.status).toBe("unmatched");
        expect(server.store.getIncident(late.id)?.state).toBe("recording");
    });

    it("leaves diagnostics everything but the body", async () => {
        const { server, incident, ids, expiryAt } = await seeded();
        expiryAt(NOW_MS + 8 * DAY).runOnce();

        const event = server.webhookEvents.get(ids.processed);
        expect(event).toMatchObject({
            webhookId: ids.processed,
            route: "realtime",
            eventType: "transcript.data",
            botId: "bot_1",
            incidentId: incident.id,
            status: "processed",
            attempts: 1,
        });
        expect(event?.bodyExpiredAt).not.toBeNull();
        // The sentinel parses, and normalizing it is harmless.
        const body: unknown = JSON.parse(event?.body ?? "");
        expect(body).toEqual({ expired: true });
        expect(normalizeRecallEvent(body).kind).toBe("ignored");
        // The trace still links the webhook to the utterance it produced.
        const linked = server.db
            .prepare("SELECT seq FROM utterances WHERE source_id = ?")
            .get(ids.processed) as { seq: number } | undefined;
        expect(linked?.seq).toBe(1);
    });

    it("runs at startup with the ages from .env", async () => {
        const quick = makeServer({
            env: { ...TEST_ENV, EXPIRE_UNMATCHED_PAYLOADS_AFTER_HOURS: "1" },
        });
        const normal = makeServer();
        for (const server of [quick, normal]) {
            server.webhookEvents.insertPending({
                webhookId: "msg_old_unmatched",
                route: "status",
                eventType: "bot.done",
                botId: "bot_other",
                body: JSON.stringify(statusEvent({ botId: "bot_other", code: "done", atSec: 0 })),
                receivedAt: new Date(NOW_MS - 2 * HOUR).toISOString(),
            });
            server.webhookEvents.markUnmatched("msg_old_unmatched", "no incident", "x");
            await server.recover();
            server.payloadExpiry.stop();
        }

        expect(quick.webhookEvents.get("msg_old_unmatched")?.body).toBe(EXPIRED_BODY);
        expect(normal.webhookEvents.get("msg_old_unmatched")?.body).not.toBe(EXPIRED_BODY);
    });
});

describe("body_expired_at migration", () => {
    it("adds the column to an existing database once", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scribe-migrate-"));
        const file = path.join(dir, "old.db");
        try {
            // A database from before the column existed.
            const old = new Database(file);
            old.exec(
                fs.readFileSync(new URL("../src/server/store/schema.sql", import.meta.url), "utf8"),
            );
            old.close();

            for (let run = 0; run < 2; run++) {
                const db = openDatabase(file);
                const columns = db.prepare("PRAGMA table_info(webhook_events)").all() as {
                    name: string;
                }[];
                expect(columns.filter((c) => c.name === "body_expired_at")).toHaveLength(1);
                db.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
