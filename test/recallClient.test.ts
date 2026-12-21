import { describe, expect, it } from "vitest";
import { VirtualScheduler } from "../src/server/lib/clock";
import {
    buildCreateBotRequest,
    RecallApiError,
    RecallClient,
    type RetryNotice,
} from "../src/server/recall/client";
import { API_KEY, FakeRecall, NOW_MS } from "./helpers";

const INPUT = {
    meetingUrl: "https://meet.google.com/abc-defg-hij",
    incidentId: "inc_test1",
    botName: "Incident Scribe",
    publicUrl: "https://scribe.example.test",
};

function setup() {
    const recall = new FakeRecall();
    const client = new RecallClient({ region: "us-west-2", apiKey: API_KEY, fetch: recall.fetch });
    const scheduler = new VirtualScheduler(NOW_MS);
    const notices: RetryNotice[] = [];
    const options = { scheduler, onRetry: (n: RetryNotice) => notices.push(n) };
    return { recall, client, scheduler, notices, options };
}

/** Let pending fetch promises resolve, then fire the retry timer. */
async function tick(scheduler: VirtualScheduler, ms: number) {
    await new Promise((resolve) => setImmediate(resolve));
    await scheduler.advanceBy(ms);
}

describe("RecallClient.createBot", () => {
    it("waits Retry-After on 507, then succeeds with the same Idempotency-Key", async () => {
        const { recall, client, scheduler, notices, options } = setup();
        recall.respond(
            { status: 507, body: { detail: "no bots" }, headers: { "Retry-After": "12" } },
            { status: 201, body: { id: "bot_123", metadata: { incident_id: "inc_test1" } } },
        );

        const pending = client.createBot(INPUT, options);

        await tick(scheduler, 11_999);
        expect(recall.requests).toHaveLength(1); // still waiting out Retry-After
        await tick(scheduler, 1);
        const bot = await pending;

        expect(bot.id).toBe("bot_123");
        expect(recall.requests).toHaveLength(2);
        for (const req of recall.requests) {
            expect(req.method).toBe("POST");
            expect(req.url).toBe("https://us-west-2.recall.ai/api/v1/bot/");
            expect(req.headers["idempotency-key"]).toBe("inc_test1");
            expect(req.headers.authorization).toBe(API_KEY);
            expect(req.body).toEqual(buildCreateBotRequest(INPUT));
        }
        expect(notices).toEqual([
            expect.objectContaining({ attempt: 2, maxAttempts: 10, delayMs: 12_000, status: 507 }),
        ]);
    });

    it("waits 30 s on a 507 without Retry-After", async () => {
        const { recall, client, scheduler, options } = setup();
        recall.respond({ status: 507 }, { status: 201, body: { id: "bot_1" } });

        const pending = client.createBot(INPUT, options);
        await tick(scheduler, 29_999);
        expect(recall.requests).toHaveLength(1);
        await tick(scheduler, 1);
        await expect(pending).resolves.toMatchObject({ id: "bot_1" });
    });

    it("resends after a network error with the same key", async () => {
        const { recall, client, scheduler, options } = setup();
        recall.respond("network-error", { status: 201, body: { id: "bot_1" } });

        const pending = client.createBot(INPUT, options);
        await tick(scheduler, 2_000);
        await expect(pending).resolves.toMatchObject({ id: "bot_1" });
        expect(recall.requests.map((r) => r.headers["idempotency-key"])).toEqual([
            "inc_test1",
            "inc_test1",
        ]);
    });

    it("does not retry a 400, and reports Recall's error code", async () => {
        const { recall, client, options } = setup();
        recall.respond({ status: 400, body: { code: "invalid_meeting_url", detail: "Bad URL" } });

        const error = await client.createBot(INPUT, options).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(RecallApiError);
        expect((error as RecallApiError).status).toBe(400);
        expect((error as RecallApiError).code).toBe("invalid_meeting_url");
        expect((error as RecallApiError).message).toContain("Bad URL");
        expect((error as RecallApiError).message).not.toContain(API_KEY);
        expect(recall.requests).toHaveLength(1);
    });

    it("does not retry a plain 500, which Recall caches against the key", async () => {
        const { recall, client, options } = setup();
        recall.respond({ status: 500 });
        await expect(client.createBot(INPUT, options)).rejects.toBeInstanceOf(RecallApiError);
        expect(recall.requests).toHaveLength(1);
    });

    it("gives up after a bounded number of attempts", async () => {
        const { recall, client, scheduler, options } = setup();
        recall.fallback = () => ({ status: 507, headers: { "Retry-After": "1" } });

        const pending = client.createBot(INPUT, options).catch((e: unknown) => e);
        for (let i = 0; i < 12; i++) await tick(scheduler, 1_000);
        const error = await pending;

        expect(error).toBeInstanceOf(RecallApiError);
        expect((error as Error).message).toMatch(/Gave up after 10 attempts/);
        expect(recall.requests).toHaveLength(10);
    });
});

describe("RecallClient other calls", () => {
    it("sends chat to everyone and asks the bot to leave", async () => {
        const { recall, client, options } = setup();
        recall.respond({ status: 200, body: {} }, { status: 200, body: {} });

        await client.sendChatToEveryone("bot_1", "line one\nline two", options);
        await client.leaveCall("bot_1", options);

        expect(recall.requests[0]).toMatchObject({
            method: "POST",
            url: "https://us-west-2.recall.ai/api/v1/bot/bot_1/send_chat_message/",
            body: { to: "everyone", message: "line one\nline two" },
        });
        expect(recall.requests[1]?.url).toBe(
            "https://us-west-2.recall.ai/api/v1/bot/bot_1/leave_call/",
        );
    });

    it("lists bots by incident metadata", async () => {
        const { recall, client, options } = setup();
        recall.respond({ status: 200, body: { next: null, results: [{ id: "bot_9" }] } });

        const bots = await client.listBotsByIncident("inc_test1", options);
        expect(bots.map((b) => b.id)).toEqual(["bot_9"]);
        expect(recall.requests[0]?.url).toBe(
            "https://us-west-2.recall.ai/api/v1/bot/?metadata__incident_id=inc_test1",
        );
    });
});
