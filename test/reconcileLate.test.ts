/**
 * Transcript reconciliation at the edges of its timing: a lost line that
 * Recall's real-time retries still deliver after it was recovered, and a
 * restart while reconciliation is running.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "../src/server/app";
import { loadEnv } from "../src/server/config/env";
import { VirtualScheduler } from "../src/server/lib/clock";
import { MockLlmProvider } from "../src/server/llm/mock";
import {
    ALEX,
    FakeRecall,
    NOW_MS,
    postWebhook,
    SAM,
    seedIncident,
    statusEvent,
    TEST_ENV,
    transcriptEvent,
} from "./helpers";

const BOT = "bot_late";
const TRANSCRIPT_ID = "tr_late";
const DOWNLOAD_URL = "https://storage.example.test/transcript.json?signature=x";

const CALL = [
    { speaker: ALEX, text: "the error rate on checkout rose to 35 percent", offsetSec: 10 },
    { speaker: SAM, text: "starting the rollback of the last deploy now", offsetSec: 20 },
    {
        speaker: SAM,
        text: "the rollback completed and the error rate is back to normal",
        offsetSec: 30,
        lost: true,
    },
    { speaker: ALEX, text: "thanks everyone lets keep monitoring", offsetSec: 40 },
];

const lineEvent = (line: (typeof CALL)[number]) =>
    transcriptEvent({
        botId: BOT,
        speaker: line.speaker,
        text: line.text,
        offsetSec: line.offsetSec,
    });

const storedTranscript = () =>
    CALL.map((line) => ({ ...lineEvent(line).data.data, language_code: "en" }));

const transcriptDone = (atSec: number) => ({
    event: "transcript.done",
    data: {
        bot: { id: BOT, metadata: {} },
        transcript: { id: TRANSCRIPT_ID, metadata: {} },
        recording: { id: "rec_late", metadata: {} },
        data: {
            code: "done",
            sub_code: null,
            updated_at: new Date(NOW_MS + atSec * 1000).toISOString(),
        },
    },
});

const tempDirs: string[] = [];
afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A server with the mock model; `hold` keeps the transcript download from ever finishing. */
function start(options: { databasePath?: string; hold?: boolean } = {}) {
    const scheduler = new VirtualScheduler(NOW_MS);
    const recall = new FakeRecall();
    recall.fallback = (request) => {
        if (request.url.includes(`/transcript/${TRANSCRIPT_ID}/`)) {
            return {
                status: 200,
                body: { id: TRANSCRIPT_ID, data: { download_url: DOWNLOAD_URL } },
            };
        }
        if (request.url === DOWNLOAD_URL) return { status: 200, body: storedTranscript() };
        return { status: 404, body: {} };
    };
    const server = createServer({
        env: loadEnv(TEST_ENV),
        databasePath: options.databasePath ?? ":memory:",
        llm: new MockLlmProvider(),
        llmStatus: { mode: "anthropic", model: "mock", reason: null },
        recallFetch: async (input, init) => {
            if (options.hold && String(input) === DOWNLOAD_URL) await new Promise(() => {});
            return recall.fetch(input, init);
        },
        scheduler,
        now: () => NOW_MS,
        dashboardDir: null,
    });
    async function advanceUntil(done: () => boolean, maxSeconds = 300) {
        for (let i = 0; i < maxSeconds && !done(); i++) {
            await server.inbox.idle();
            await scheduler.advanceBy(1000);
            for (let j = 0; j < 5; j++) await new Promise((resolve) => setImmediate(resolve));
        }
        await server.inbox.idle();
    }
    return { server, advanceUntil };
}

/** The call with the lost line missing, then call_ended and transcript.done. */
async function playCallWithLostLine(s: ReturnType<typeof start>) {
    const incident = seedIncident(s.server, BOT);
    s.server.store.updateIncident(incident.id, {
        recordingStartedAt: new Date(NOW_MS).toISOString(),
    });
    for (const line of CALL.filter((l) => !l.lost)) {
        await postWebhook(s.server, "realtime", lineEvent(line));
    }
    await postWebhook(
        s.server,
        "status",
        statusEvent({ botId: BOT, code: "call_ended", atSec: 50 }),
    );
    await postWebhook(s.server, "status", transcriptDone(52));
    return incident.id;
}

describe("a lost line that still arrives live after it was recovered", () => {
    it("keeps the recovered line and does not store the live copy", async () => {
        const s = start();
        const incidentId = await playCallWithLostLine(s);
        await s.advanceUntil(() => s.server.store.getReconciliation(incidentId)?.status === "done");
        expect(s.server.store.getReconciliation(incidentId)?.recovered).toBe(1);

        // Recall's retry of the lost transcript.data, with its own webhook-id.
        await postWebhook(s.server, "realtime", lineEvent(CALL[2]!), { id: "msg_lost_retry" });
        await s.advanceUntil(() => false, 120);

        const rollbackLines = s.server.store
            .listUtterances(incidentId)
            .filter((u) => u.text.includes("rollback completed"));
        expect(rollbackLines.map((u) => u.source)).toEqual(["recovered"]);
        expect(
            s.server.store
                .listActivity(incidentId)
                .some((a) => a.message.includes("arrived live after it had been recovered")),
        ).toBe(true);
    });
});

describe("a restart while reconciliation is running", () => {
    function tempDatabase(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "incident-scribe-reconcile-"));
        tempDirs.push(dir);
        return path.join(dir, "test.db");
    }

    it("runs it again from the saved transcript ID", async () => {
        const databasePath = tempDatabase();
        const first = start({ databasePath, hold: true });
        const incidentId = await playCallWithLostLine(first);
        await first.advanceUntil(() => false, 5);
        const saved = first.server.store.getReconciliation(incidentId);
        expect(saved?.status).toBe("running");
        expect(saved?.transcriptId).toBe(TRANSCRIPT_ID);

        const second = start({ databasePath });
        await second.server.recover();
        await second.advanceUntil(
            () =>
                second.server.store.getReconciliation(incidentId)?.status === "done" &&
                second.server.store.getIncident(incidentId)?.state === "completed",
        );

        expect(second.server.store.getReconciliation(incidentId)?.recovered).toBe(1);
        expect(second.server.store.listUtterances(incidentId)).toHaveLength(4);
    });

    it("marks a running job with no saved transcript ID as failed instead of leaving it running", async () => {
        const databasePath = tempDatabase();
        const first = start({ databasePath });
        const incident = seedIncident(first.server, BOT);
        first.server.store.saveReconciliation(incident.id, {
            status: "running",
            capturedLive: 0,
            storedTranscript: null,
            recovered: 0,
            possibleDuplicates: 0,
            rebuilt: false,
            reason: null,
            finishedAt: null,
        });

        const second = start({ databasePath });
        await second.server.recover();

        const summary = second.server.store.getReconciliation(incident.id);
        expect(summary?.status).toBe("failed");
        expect(summary?.reason).toMatch(/restart/);
    });
});
