import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server/app";
import { loadEnv } from "../src/server/config/env";
import { VirtualScheduler } from "../src/server/lib/clock";
import type { LlmProvider } from "../src/server/llm/provider";
import type { RecallInbound } from "../src/server/recall/normalize";
import { NOW_MS } from "./helpers";

/**
 * Deleting an incident while background work for it is still running (a
 * postmortem regeneration, a chat answer, analysis timers) must neither crash
 * the server nor leave that work running.
 */

function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
}

/** A model whose slow calls each test can hold open. */
function slowModel(hold: Promise<void>): LlmProvider {
    return {
        name: "mock",
        model: "slow",
        async analyze() {
            return { timeline: [], actions: [], situation: null };
        },
        async writePostmortemNarrative() {
            await hold;
            return { summary: "s", impact: "i" };
        },
        async answerQuestion() {
            await hold;
            return "an answer";
        },
    };
}

function serverWith(llm: LlmProvider) {
    const scheduler = new VirtualScheduler(NOW_MS);
    const server = createServer({
        env: loadEnv({}),
        databasePath: ":memory:",
        llm,
        llmStatus: { mode: "anthropic", model: llm.model, reason: null },
        scheduler,
        now: () => scheduler.now(),
        dashboardDir: null,
    });
    const incident = server.store.createIncident({
        title: "Checkout errors",
        service: null,
        severity: null,
        meetingUrl: null,
        mode: "live",
        autoCatchup: true,
        analysisMode: "mock",
    });
    server.store.setBotId(incident.id, "bot_1");
    return { server, scheduler, id: incident.id };
}

const ALEX = { id: "100", stableId: null, name: "Alex", isHost: false };

function said(text: string): RecallInbound {
    return {
        kind: "transcript",
        botId: "bot_1",
        final: true,
        participant: ALEX,
        text,
        startedAt: null,
        startOffsetSec: null,
        endOffsetSec: null,
    };
}

function typed(text: string): RecallInbound {
    return { kind: "chat", botId: "bot_1", participant: ALEX, text, to: null, at: null };
}

async function flush(): Promise<void> {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

// Vitest also fails a run on an unhandled rejection; collecting them here
// makes the expectation explicit. Work for a deleted incident should stop
// quietly, so nothing should be logged as an error either.
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
    process.off("unhandledRejection", onUnhandled);
    errors.mockRestore();
});

describe("deleting an incident with work in flight", () => {
    it("drops a postmortem regeneration that finishes after the delete", async () => {
        const model = gate();
        const { server, id } = serverWith(slowModel(model.promise));
        server.store.updateIncident(id, { state: "completed" });
        server.store.savePostmortem({
            incidentId: id,
            markdown: "draft",
            coversThroughSeq: 0,
            analysisRevision: 0,
            complete: false,
            incompleteReason: "test",
            stale: false,
            model: "slow",
            generatedAt: new Date(NOW_MS).toISOString(),
        });

        // Late transcript after the report: the finalizer starts a regeneration.
        server.ingest.apply(id, said("one more thing"), "wh_late");
        await flush();

        const deleted = await request(server.apiApp).delete(`/api/incidents/${id}`).send({});
        expect(deleted.status).toBe(204);
        model.open();
        await flush();

        expect(unhandled).toEqual([]);
        expect(errors).not.toHaveBeenCalled();
        expect(server.store.getIncident(id)).toBeNull();
    });

    it("drops a chat answer that arrives after the delete", async () => {
        const model = gate();
        const { server, id } = serverWith(slowModel(model.promise));
        server.store.updateIncident(id, { state: "recording" });
        server.ingest.apply(id, typed("@scribe what changed?"), "wh_chat");
        await flush();

        server.store.updateIncident(id, { state: "completed" });
        const deleted = await request(server.apiApp).delete(`/api/incidents/${id}`).send({});
        expect(deleted.status).toBe(204);
        model.open();
        await flush();

        expect(unhandled).toEqual([]);
        expect(errors).not.toHaveBeenCalled();
    });

    it("cancels the incident's analysis and catch-up timers", async () => {
        const { server, scheduler, id } = serverWith(slowModel(Promise.resolve()));
        server.store.updateIncident(id, { state: "recording" });
        server.ingest.apply(id, said("error rate is up"), "wh_1");
        expect(scheduler.pending).toBeGreaterThan(0); // the analyzer's batching timer

        server.store.updateIncident(id, { state: "completed" });
        await request(server.apiApp).delete(`/api/incidents/${id}`).send({});
        expect(scheduler.pending).toBe(0);
    });
});
