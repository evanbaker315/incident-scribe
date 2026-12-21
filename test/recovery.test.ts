import request from "supertest";
import { describe, expect, it } from "vitest";
import { IncidentDiagnosticsSchema, ReconciliationSummarySchema } from "../src/shared/api";
import { createServer } from "../src/server/app";
import { loadEnv } from "../src/server/config/env";
import { inSpokenOrder } from "../src/server/incidents/chronology";
import { VirtualScheduler } from "../src/server/lib/clock";
import { DiagnosticsStore } from "../src/server/store/diagnosticsStore";
import { MockLlmProvider } from "../src/server/llm/mock";
import {
    ALEX,
    API_KEY,
    FakeRecall,
    type FakeParticipant,
    NOW_MS,
    postWebhook,
    SAM,
    seedIncident,
    statusEvent,
    TEST_ENV,
    transcriptEvent,
} from "./helpers";

/**
 * Deterministic transcript recovery, end to end: one finalized utterance is
 * withheld from ingest (as if its webhook exhausted Recall's retries), and
 * Recall's stored transcript, served by a fake, contains it.
 */

const BOT = "bot_recover";
const TRANSCRIPT_ID = "tr_recover_1";
const DOWNLOAD_URL = "https://storage.example.test/transcripts/tr_recover_1.json?signature=fake";

const CALL: { speaker: FakeParticipant; text: string; offsetSec: number; lost?: true }[] = [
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

/** Recall's stored transcript JSON (download-schemas#json-transcript-download-url). */
function storedTranscriptJson() {
    return CALL.map((line) => {
        const event = transcriptEvent({
            botId: BOT,
            speaker: line.speaker,
            text: line.text,
            offsetSec: line.offsetSec,
        });
        return { ...event.data.data, language_code: "en" };
    });
}

function setup(options: { downloadGate?: Promise<void> } = {}) {
    const scheduler = new VirtualScheduler(NOW_MS);
    const recall = new FakeRecall();
    recall.fallback = (req) => {
        if (req.url === `https://us-west-2.recall.ai/api/v1/transcript/${TRANSCRIPT_ID}/`) {
            return {
                status: 200,
                body: { id: TRANSCRIPT_ID, data: { download_url: DOWNLOAD_URL } },
            };
        }
        if (req.url === DOWNLOAD_URL) return { status: 200, body: storedTranscriptJson() };
        return { status: 404, body: { detail: "not found" } };
    };
    const server = createServer({
        env: loadEnv(TEST_ENV),
        databasePath: ":memory:",
        llm: new MockLlmProvider(),
        llmStatus: { mode: "anthropic", model: "mock", reason: null },
        // Optionally hold the transcript download, to act while reconciliation runs.
        recallFetch: async (input, init) => {
            if (String(input) === DOWNLOAD_URL && options.downloadGate) await options.downloadGate;
            return recall.fetch(input, init);
        },
        scheduler,
        now: () => NOW_MS,
        dashboardDir: null,
    });
    const incident = seedIncident(server, BOT);
    server.store.updateIncident(incident.id, {
        recordingStartedAt: new Date(NOW_MS).toISOString(),
    });
    return { server, scheduler, recall, id: incident.id };
}

async function advanceUntil(
    s: ReturnType<typeof setup>,
    done: () => boolean,
    maxSeconds = 300,
): Promise<void> {
    for (let i = 0; i < maxSeconds && !done(); i++) {
        await s.server.inbox.idle();
        await s.scheduler.advanceBy(1_000);
        for (let j = 0; j < 5; j++) await new Promise((resolve) => setImmediate(resolve));
    }
    await s.server.inbox.idle();
}

function transcriptDone(webhookAtSec: number) {
    return {
        event: "transcript.done",
        data: {
            bot: { id: BOT, metadata: {} },
            transcript: { id: TRANSCRIPT_ID, metadata: {} },
            recording: { id: "rec_recover", metadata: {} },
            data: {
                code: "done",
                sub_code: null,
                updated_at: new Date(NOW_MS + webhookAtSec * 1000).toISOString(),
            },
        },
    };
}

describe("transcript recovery after a lost webhook", () => {
    it("inserts the lost line once, in spoken order, and the postmortem includes it", async () => {
        const s = setup();
        const { server, recall, id } = s;

        for (const line of CALL.filter((l) => !l.lost)) {
            await postWebhook(
                server,
                "realtime",
                transcriptEvent({
                    botId: BOT,
                    speaker: line.speaker,
                    text: line.text,
                    offsetSec: line.offsetSec,
                }),
            );
        }
        await advanceUntil(s, () => false, 20);
        expect(server.store.listUtterances(id)).toHaveLength(3);

        await postWebhook(
            server,
            "status",
            statusEvent({ botId: BOT, code: "call_ended", atSec: 50 }),
        );
        await postWebhook(server, "status", transcriptDone(52));
        await advanceUntil(s, () => server.store.getIncident(id)?.state === "completed");

        // Inserted once, with a new ID, and shown where it was said.
        const utterances = server.store.listUtterances(id);
        expect(utterances.map((u) => [u.id, u.source])).toEqual([
            ["U1", "live"],
            ["U2", "live"],
            ["U3", "live"],
            ["U4", "recovered"],
        ]);
        expect(inSpokenOrder(utterances).map((u) => u.text)).toEqual(CALL.map((l) => l.text));

        // Retrieve Transcript is authenticated; the pre-signed download is not.
        const retrieve = recall.requests.find((r) =>
            r.url.includes(`/transcript/${TRANSCRIPT_ID}/`),
        );
        const download = recall.requests.find((r) => r.url === DOWNLOAD_URL);
        expect(retrieve?.headers.authorization).toBe(API_KEY);
        expect(download?.method).toBe("GET");
        expect(download?.headers.authorization).toBeUndefined();

        // The record was rebuilt and the report covers the recovered line.
        const postmortem = server.store.getLatestPostmortem(id);
        expect(postmortem?.complete).toBe(true);
        expect(postmortem?.coversThroughSeq).toBe(4);
        expect(postmortem?.markdown).toContain("back to normal");
        expect(postmortem?.markdown).toContain("U4");

        const summary = ReconciliationSummarySchema.parse(
            (await request(server.apiApp).get(`/api/incidents/${id}/reconciliation`)).body,
        );
        expect(summary).toMatchObject({
            status: "done",
            capturedLive: 3,
            storedTranscript: 4,
            recovered: 1,
            possibleDuplicates: 0,
            rebuilt: true,
        });
        expect(server.store.listActivity(id).map((a) => a.message)).toContainEqual(
            "Recovered 1 utterance(s) from Recall's stored transcript. The incident record was rebuilt in speech order.",
        );

        // A repeated transcript.done (a new webhook) adds nothing and rewrites nothing.
        const revisions = postmortem?.revision;
        await postWebhook(server, "status", transcriptDone(60));
        await advanceUntil(s, () => false, 30);
        expect(server.store.listUtterances(id)).toHaveLength(4);
        expect(server.store.getLatestPostmortem(id)?.revision).toBe(revisions);
    });

    it("never downloads anything for a zero-data-retention incident", async () => {
        const s = setup();
        const { server, recall, id } = s;
        server.store.updateIncident(id, { retention: "none" });
        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: BOT, speaker: ALEX, text: CALL[0].text, offsetSec: 10 }),
        );
        await postWebhook(
            server,
            "status",
            statusEvent({ botId: BOT, code: "call_ended", atSec: 50 }),
        );
        await postWebhook(server, "status", transcriptDone(52));
        await advanceUntil(s, () => server.store.getIncident(id)?.state === "completed");

        expect(recall.requests.filter((r) => r.url.includes("/transcript/"))).toHaveLength(0);
        expect(recall.requests.filter((r) => r.url === DOWNLOAD_URL)).toHaveLength(0);
        expect(server.store.getReconciliation(id)?.status).toBe("skipped");
        expect(server.store.getLatestPostmortem(id)?.complete).toBe(true);
    });

    it("keeps a person's edit saved during reconciliation, and records the rebuild batches", async () => {
        let openDownload!: () => void;
        const s = setup({ downloadGate: new Promise<void>((resolve) => (openDownload = resolve)) });
        const { server, id } = s;

        for (const line of CALL.filter((l) => !l.lost)) {
            await postWebhook(
                server,
                "realtime",
                transcriptEvent({
                    botId: BOT,
                    speaker: line.speaker,
                    text: line.text,
                    offsetSec: line.offsetSec,
                }),
            );
        }
        await postWebhook(
            server,
            "status",
            statusEvent({ botId: BOT, code: "call_ended", atSec: 50 }),
        );
        await advanceUntil(s, () => server.store.getIncident(id)?.state === "completed");
        const generated = server.store.getLatestPostmortem(id);
        expect(generated?.source ?? "generated").toBe("generated");

        // transcript.done arrives late; the download is held, so reconciliation is running...
        await postWebhook(server, "status", transcriptDone(120));
        await advanceUntil(s, () => false, 3);
        const running = await request(server.apiApp).get(`/api/incidents/${id}/reconciliation`);
        expect(running.body.status).toBe("running");

        // ...when a person saves an edit.
        const edit = await request(server.apiApp)
            .put(`/api/incidents/${id}/postmortem`)
            .send({ markdown: "# Edited by a person", basedOnRevision: generated?.revision });
        expect(edit.status).toBe(200);

        openDownload();
        await advanceUntil(s, () => server.store.getReconciliation(id)?.status === "done");
        await advanceUntil(s, () => false, 30);

        // The recovery happened and the record was rebuilt...
        expect(server.store.getReconciliation(id)).toMatchObject({ recovered: 1, rebuilt: true });
        // ...but the edit is still the latest revision, flagged as having newer call data.
        const latest = server.store.getLatestPostmortem(id);
        expect(latest).toMatchObject({ source: "edited", markdown: "# Edited by a person" });
        expect(latest?.revision).toBe(edit.body.revision);
        expect(latest?.stale).toBe(true);

        // Diagnostics: the rebuild's batches are recorded as kind "rebuild",
        // covering every utterance in speech order, and the summary is shown.
        const batches = new DiagnosticsStore(server.db).listBatches(id);
        const rebuild = batches.filter((b) => b.kind === "rebuild");
        expect(batches.some((b) => b.kind === "live")).toBe(true);
        expect(rebuild.length).toBeGreaterThan(0);
        expect(rebuild.flatMap((b) => b.utteranceIds)).toEqual(["U1", "U2", "U4", "U3"]);
        const diagnostics = IncidentDiagnosticsSchema.parse(
            (await request(server.apiApp).get(`/api/incidents/${id}/diagnostics`)).body,
        );
        expect(diagnostics.reconciliation).toMatchObject({ status: "done", recovered: 1 });
    });
});
