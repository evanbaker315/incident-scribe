import { describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "../src/shared/api";
import { createServer, type IncidentScribeServer } from "../src/server/app";
import { loadEnv } from "../src/server/config/env";
import { VirtualScheduler } from "../src/server/lib/clock";
import type { LlmProvider } from "../src/server/llm/provider";
import {
    makeServer,
    NOW_MS,
    postWebhook,
    SECRET,
    seedIncident,
    TEST_ENV,
    transcriptEvent,
    webhookId,
} from "./helpers";

/**
 * Live captions end to end: a signed transcript.partial_data webhook becomes
 * a `caption` stream event and nothing else.
 */

function countRows(server: IncidentScribeServer, table: string): number {
    return (server.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function captured(server: IncidentScribeServer, incidentId: string) {
    const events: StreamEvent[] = [];
    server.bus.subscribe(incidentId, (event) => events.push(event));
    return {
        events,
        captions: () => events.flatMap((e) => (e.type === "caption" ? [e.caption.text] : [])),
        clears: () => events.flatMap((e) => (e.type === "caption_clear" ? [e.key] : [])),
    };
}

describe("live captions from partial transcripts", () => {
    it("publishes a caption without storing, analyzing or listing the webhook", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        const stream = captured(server, incident.id);
        const added: string[] = [];
        server.hooks.add({ utteranceAdded: (_id, u) => added.push(u.text) });

        const partial = transcriptEvent({ botId: "bot_1", text: "the database", final: false });
        const response = await postWebhook(server, "realtime", partial);
        await server.settle();

        expect(response.status).toBe(200);
        expect(stream.captions()).toEqual(["the database"]);
        expect(countRows(server, "webhook_events")).toBe(0);
        expect(countRows(server, "utterances")).toBe(0);
        expect(added).toEqual([]);
        expect(server.store.getAnalysisStatus(incident.id).lastSeq).toBe(0);

        // The final replaces the caption and is the only thing stored.
        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", text: "the database pool is exhausted" }),
        );
        await server.settle();
        expect(stream.clears()).toEqual(["100@10"]);
        expect(server.store.listUtterances(incident.id).map((u) => u.text)).toEqual([
            "the database pool is exhausted",
        ]);
        expect(added).toEqual(["the database pool is exhausted"]);
        expect(countRows(server, "webhook_events")).toBe(1);
    });

    it("drops a retried partial by webhook-id", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        const stream = captured(server, incident.id);
        const partial = transcriptEvent({ botId: "bot_1", text: "the database", final: false });
        const id = webhookId();

        await postWebhook(server, "realtime", partial, { id });
        await postWebhook(server, "realtime", partial, { id });
        await server.settle();

        expect(stream.captions()).toEqual(["the database"]);
    });

    it("rejects an unsigned partial and shows nothing", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        const stream = captured(server, incident.id);
        const other = `whsec_${Buffer.from("not-the-workspace-secret-at-all!").toString("base64")}`;
        expect(other).not.toBe(SECRET);

        const response = await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", text: "the database", final: false }),
            { secret: other },
        );
        await server.settle();

        expect(response.status).toBe(401);
        expect(stream.events).toEqual([]);
    });

    it("ignores partials for a bot this app did not create", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        const stream = captured(server, incident.id);
        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_other", text: "hello", final: false }),
        );
        await server.settle();
        expect(stream.events).toEqual([]);
        expect(countRows(server, "webhook_events")).toBe(0);
    });

    it("keeps captions flowing when analysis fails", async () => {
        const scheduler = new VirtualScheduler(NOW_MS);
        const failing: LlmProvider = {
            name: "anthropic",
            model: "failing-model",
            analyze: vi.fn(async () => {
                throw new Error("model unavailable");
            }),
            async writePostmortemNarrative() {
                throw new Error("model unavailable");
            },
            async answerQuestion() {
                throw new Error("model unavailable");
            },
        };
        const server = createServer({
            env: loadEnv(TEST_ENV),
            databasePath: ":memory:",
            llm: failing,
            llmStatus: { mode: "anthropic", model: failing.model, reason: null },
            scheduler,
            now: () => NOW_MS,
            dashboardDir: null,
        });
        const incident = seedIncident(server, "bot_1");
        const stream = captured(server, incident.id);
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});

        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", text: "error rate is at 35 percent", offsetSec: 10 }),
        );
        await server.inbox.idle();
        await scheduler.advanceBy(30_000); // let the analysis batch run and fail
        expect(failing.analyze).toHaveBeenCalled();
        expect(server.store.getAnalysisStatus(incident.id).error).not.toBeNull();

        await postWebhook(
            server,
            "realtime",
            transcriptEvent({
                botId: "bot_1",
                text: "we are rolling",
                final: false,
                offsetSec: 20,
            }),
        );
        await server.inbox.idle();
        errors.mockRestore();

        expect(stream.captions()).toEqual(["we are rolling"]);
    });
});

describe("live captions in the simulated incident", () => {
    async function replayCaptions() {
        const server = createServer({
            env: loadEnv({}),
            databasePath: ":memory:",
            llm: null,
            llmStatus: { mode: "none", model: null, reason: "not configured" },
            dashboardDir: null,
        });
        const published: StreamEvent[] = [];
        const publish = server.bus.publish.bind(server.bus);
        server.bus.publish = (incidentId, event) => {
            if (event.type === "caption" || event.type === "caption_clear") published.push(event);
            publish(incidentId, event);
        };
        const incident = await server.replay.runToCompletion();
        return { server, incident, published };
    }

    it("emits word-by-word captions on the virtual clock, and clears them all", async () => {
        const { server, incident, published } = await replayCaptions();

        const texts = published.flatMap((e) => (e.type === "caption" ? [e.caption.text] : []));
        expect(texts.slice(0, 3)).toEqual(["we", "we are", "we are investigating"]);

        const shown = new Set<string>();
        for (const event of published) {
            if (event.type === "caption") shown.add(event.caption.key);
            else if (event.type === "caption_clear") shown.delete(event.key);
        }
        expect(shown.size).toBe(0);

        // Partials never became utterances.
        expect(server.store.listUtterances(incident.id)).toHaveLength(11);
    });

    it("emits the same captions every run", async () => {
        const shape = (events: StreamEvent[]) =>
            events.map((e) =>
                e.type === "caption"
                    ? [e.caption.key, e.caption.text, e.caption.speaker]
                    : e.type === "caption_clear"
                      ? ["clear", e.key]
                      : [],
            );
        const first = shape((await replayCaptions()).published);
        const second = shape((await replayCaptions()).published);
        expect(first.length).toBeGreaterThan(100);
        expect(second).toEqual(first);
    });
});
