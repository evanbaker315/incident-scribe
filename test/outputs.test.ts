import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server/app";
import { loadEnv } from "../src/server/config/env";
import { normalizeRecallEvent } from "../src/server/recall/normalize";
import type { ChatMessage, Incident, Postmortem } from "../src/shared/domain";
import {
    makeServer,
    postWebhook,
    seedIncident,
    statusEvent,
    TEST_ENV,
    type TestServer,
} from "./helpers";

/**
 * Slack and Discord outputs against local fake webhook servers. Nothing here
 * reaches a real Slack or Discord.
 */

// The secret part of a webhook URL is its path. These are fictional.
const SLACK_PATH = "/services/T0000/B0000/slack-secret-token-0001";
const DISCORD_PATH = "/api/webhooks/1234/discord-secret-token-0001";

interface Received {
    path: string;
    body: Record<string, unknown>;
}

type Reply = (res: http.ServerResponse, req: http.IncomingMessage) => void;

/** A local stand-in for an incoming-webhook endpoint. */
class FakeWebhook {
    readonly received: Received[] = [];
    private readonly replies: Reply[] = [];
    private server!: http.Server;
    url = "";

    constructor(
        private readonly path: string,
        private readonly ok: Reply,
    ) {}

    async start(): Promise<this> {
        this.server = http.createServer((req, res) => {
            let raw = "";
            req.on("data", (chunk) => (raw += chunk));
            req.on("end", () => {
                this.received.push({ path: req.url ?? "", body: JSON.parse(raw) });
                (this.replies.shift() ?? this.ok)(res, req);
            });
        });
        await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
        const { port } = this.server.address() as AddressInfo;
        this.url = `http://127.0.0.1:${port}${this.path}`;
        return this;
    }

    /** Queue replies for the next requests, in order. */
    reply(...replies: Reply[]): this {
        this.replies.push(...replies);
        return this;
    }

    close(): Promise<void> {
        this.server.closeAllConnections();
        return new Promise((resolve) => this.server.close(() => resolve()));
    }
}

const slackOk: Reply = (res) => res.writeHead(200, { "content-type": "text/plain" }).end("ok");
const discordOk: Reply = (res) => res.writeHead(204).end();
const status =
    (code: number, body = "", headers: Record<string, string> = {}): Reply =>
    (res) =>
        res.writeHead(code, headers).end(body);
/** Takes the request, then hangs up without answering. */
const hangUp: Reply = (_res, req) => req.socket.destroy();

const open: FakeWebhook[] = [];
afterEach(async () => {
    await Promise.all(open.splice(0).map((f) => f.close()));
    vi.restoreAllMocks();
});

async function fakes() {
    const slack = await new FakeWebhook(SLACK_PATH, slackOk).start();
    const discord = await new FakeWebhook(DISCORD_PATH, discordOk).start();
    open.push(slack, discord);
    return { slack, discord };
}

function outputEnv(slack: FakeWebhook, discord: FakeWebhook, extra: Record<string, string> = {}) {
    return {
        ...TEST_ENV,
        SLACK_WEBHOOK_URL: slack.url,
        DISCORD_WEBHOOK_URL: discord.url,
        SLACK_LABEL: "#incidents-test",
        DISCORD_LABEL: "#incidents-test",
        ...extra,
    };
}

/** Waits for background sends, running retry timers on the virtual clock. */
async function settleOutputs(server: TestServer): Promise<void> {
    for (let i = 0; i < 400; i++) {
        await server.settle();
        if (!server.outputs.busy) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("outputs did not settle");
}

function optIn(server: TestServer, incident: Incident, slack = true, discord = true) {
    return server.store.updateIncident(incident.id, { outputs: { slack, discord } });
}

function acceptedCatchup(incidentId: string, text: string): ChatMessage {
    return {
        id: "chat_1",
        incidentId,
        direction: "outbound",
        kind: "catchup",
        sender: null,
        recipients: "Everyone in the meeting",
        text,
        status: "accepted",
        error: null,
        createdAt: new Date().toISOString(),
    };
}

function postmortem(incidentId: string, revision: number, extra: Partial<Postmortem> = {}) {
    return {
        incidentId,
        revision,
        markdown: "# Postmortem\n\nThe rollback restored checkout.",
        coversThroughSeq: 3,
        analysisRevision: 2,
        complete: true,
        incompleteReason: null,
        stale: false,
        model: "mock",
        generatedAt: new Date().toISOString(),
        ...extra,
    } satisfies Postmortem;
}

function headlines(fake: FakeWebhook): string[] {
    return fake.received.map((r) => String(r.body.text ?? r.body.content));
}

describe("opting in", () => {
    it("stores the per-incident choice from New incident, off by default", async () => {
        const { slack, discord } = await fakes();
        const server = makeServer({ env: outputEnv(slack, discord) });
        server.recall.respond({ status: 201, body: { id: "bot_1" } });
        server.recall.respond({ status: 201, body: { id: "bot_2" } });

        const chosen = await request(server.apiApp).post("/api/incidents").send({
            title: "Checkout errors",
            meetingUrl: "https://meet.google.com/abc-defg-hij",
            postToSlack: true,
        });
        const plain = await request(server.apiApp).post("/api/incidents").send({
            title: "Login errors",
            meetingUrl: "https://meet.google.com/abc-defg-hik",
        });

        expect(chosen.body.outputs).toEqual({ slack: true, discord: false });
        expect(plain.body.outputs).toEqual({ slack: false, discord: false });
        await server.settle();
    });

    it("stores an opt-in for an unconfigured target as off", async () => {
        const server = makeServer();
        server.recall.respond({ status: 201, body: { id: "bot_1" } });
        const created = await request(server.apiApp).post("/api/incidents").send({
            title: "Checkout errors",
            meetingUrl: "https://meet.google.com/abc-defg-hij",
            postToSlack: true,
            postToDiscord: true,
        });
        expect(created.body.outputs).toEqual({ slack: false, discord: false });
        await server.settle();
    });

    it("reports configured targets and labels in /api/health", async () => {
        const { slack, discord } = await fakes();
        const server = makeServer({ env: { ...TEST_ENV, SLACK_WEBHOOK_URL: slack.url } });
        const health = await request(server.apiApp).get("/api/health");
        expect(health.body.outputs).toEqual({
            slack: { configured: true, label: null },
            discord: { configured: false, label: null },
            replaySendsOutputs: false,
        });
        void discord;
    });
});

describe("posting updates", () => {
    it("posts recording started, accepted catch-ups and one postmortem to each chosen target", async () => {
        const { slack, discord } = await fakes();
        const server = makeServer({ env: outputEnv(slack, discord) });
        const incident = optIn(
            server,
            server.store.updateIncident(seedIncident(server, "bot_1").id, { state: "in_call" }),
            true,
            false,
        );

        // Recording starts; Recall repeats the status (a new webhook-id).
        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "in_call_recording", atSec: 5 }),
        );
        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "in_call_recording", atSec: 5 }),
        );

        // A catch-up Recall accepted is mirrored; one it rejected is not.
        server.recall.respond({ status: 200, body: {} });
        await server.manual.sendCatchup!(incident.id);
        server.recall.respond({ status: 400, body: { detail: "bot not in call" } });
        await server.manual.sendCatchup!(incident.id);

        // The first complete generated revision is posted; a regeneration is not.
        server.hooks.postmortemSaved(incident.id, postmortem(incident.id, 1));
        server.hooks.postmortemSaved(incident.id, postmortem(incident.id, 2));
        await settleOutputs(server);

        expect(headlines(slack)).toEqual([
            "Incident Scribe is recording: Checkout errors",
            "Catch-up posted in the meeting: Checkout errors",
            "Postmortem draft ready: Checkout errors (revision 1)",
        ]);
        expect(slack.received.every((r) => r.path === SLACK_PATH)).toBe(true);
        expect(discord.received).toHaveLength(0);

        const deliveries = (
            await request(server.apiApp).get(`/api/incidents/${incident.id}/outputs`)
        ).body;
        expect(
            deliveries.map((d: { deliveryKey: string; status: string }) => [
                d.deliveryKey,
                d.status,
            ]),
        ).toEqual([
            [`${incident.id}:slack:recording_started:start`, "delivered"],
            [expect.stringMatching(new RegExp(`^${incident.id}:slack:catchup:`)), "delivered"],
            [`${incident.id}:slack:postmortem:first`, "delivered"],
        ]);
    });

    it("skips incomplete and edited revisions for the automatic postmortem post", async () => {
        const { slack, discord } = await fakes();
        const server = makeServer({ env: outputEnv(slack, discord) });
        const incident = optIn(server, seedIncident(server, "bot_1"));

        server.hooks.postmortemSaved(incident.id, postmortem(incident.id, 1, { complete: false }));
        server.hooks.postmortemSaved(incident.id, postmortem(incident.id, 2, { source: "edited" }));
        await settleOutputs(server);
        expect(slack.received).toHaveLength(0);

        server.hooks.postmortemSaved(incident.id, postmortem(incident.id, 3));
        await settleOutputs(server);
        expect(headlines(slack)).toEqual(["Postmortem draft ready: Checkout errors (revision 3)"]);
        expect(headlines(discord)).toEqual([
            "Postmortem draft ready: Checkout errors (revision 3)",
        ]);
    });

    it("never posts for an incident that did not opt in", async () => {
        const { slack, discord } = await fakes();
        const server = makeServer({ env: outputEnv(slack, discord) });
        const incident = server.store.updateIncident(seedIncident(server, "bot_1").id, {
            state: "in_call",
        });
        expect(incident.outputs).toEqual({ slack: false, discord: false });

        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "in_call_recording", atSec: 5 }),
        );
        server.hooks.catchupSent(incident.id, acceptedCatchup(incident.id, "Summary so far"));
        server.hooks.postmortemSaved(incident.id, postmortem(incident.id, 1));
        await settleOutputs(server);

        expect(slack.received).toHaveLength(0);
        expect(discord.received).toHaveLength(0);
        expect(server.outputs.list(incident.id)).toEqual([]);
    });

    it("sanitizes mentions from the transcript before posting", async () => {
        const { slack, discord } = await fakes();
        const server = makeServer({ env: outputEnv(slack, discord) });
        const incident = optIn(server, seedIncident(server, "bot_1"));

        const transcript =
            "jordan said page @here, <!channel> and @everyone [status](https://evil.example)";
        server.hooks.catchupSent(incident.id, acceptedCatchup(incident.id, transcript));
        await settleOutputs(server);

        const slackJson = JSON.stringify(slack.received[0].body);
        expect(slack.received[0].body.parse).toBe("none");
        expect(slackJson).not.toMatch(/@(here|channel|everyone)/);
        expect(slackJson).not.toContain("<!channel>");

        const discordBody = discord.received[0].body;
        expect(discordBody.allowed_mentions).toEqual({ parse: [] });
        expect(JSON.stringify(discordBody)).not.toMatch(/@(here|everyone)/);
        expect(JSON.stringify(discordBody)).not.toContain("[status](");
    });
});

describe("delivery outcomes (best-effort)", () => {
    it("retries a 429 after Retry-After, and gives up after three retries on 5xx", async () => {
        const { slack, discord } = await fakes();
        slack.reply(status(429, "rate_limited", { "retry-after": "3" }));
        discord.reply(status(503), status(502), status(500), status(503));
        const server = makeServer({ env: outputEnv(slack, discord) });
        const incident = optIn(server, seedIncident(server, "bot_1"));

        server.hooks.catchupSent(incident.id, acceptedCatchup(incident.id, "Summary"));
        // Let both first attempts complete without advancing the virtual clock.
        for (let i = 0; i < 100 && slack.received.length + discord.received.length < 2; i++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        const [waiting] = server.outputs.list(incident.id).filter((d) => d.target === "slack");
        expect(waiting.status).toBe("pending");
        expect(waiting.lastError).toMatch(/HTTP 429.*Retrying in 3 s/);

        await settleOutputs(server);
        const byTarget = Object.fromEntries(
            server.outputs.list(incident.id).map((d) => [d.target, d]),
        );
        expect(byTarget.slack).toMatchObject({ status: "delivered", attempts: 2 });
        expect(slack.received).toHaveLength(2);
        expect(byTarget.discord).toMatchObject({ status: "failed", attempts: 4 });
        expect(byTarget.discord.lastError).toMatch(/Gave up after 4 attempts/);
        expect(discord.received).toHaveLength(4);

        const activity = server.store.listActivity(incident.id).map((a) => a.message);
        expect(
            activity.some((m) => /Discord \(#incidents-test\): the catch-up post failed/.test(m)),
        ).toBe(true);
    });

    it("does not retry a 4xx", async () => {
        const { slack, discord } = await fakes();
        slack.reply(status(404, "no_service"));
        const server = makeServer({ env: outputEnv(slack, discord) });
        const incident = optIn(server, seedIncident(server, "bot_1"), true, false);

        server.hooks.catchupSent(incident.id, acceptedCatchup(incident.id, "Summary"));
        await settleOutputs(server);

        expect(slack.received).toHaveLength(1);
        expect(server.outputs.list(incident.id)[0]).toMatchObject({
            status: "failed",
            attempts: 1,
            lastError: "HTTP 404: no_service",
        });
    });

    it("marks a send with no response ambiguous, never retries it, and lets a person send it again", async () => {
        const { slack, discord } = await fakes();
        slack.reply(hangUp);
        const server = makeServer({ env: outputEnv(slack, discord) });
        const incident = optIn(server, seedIncident(server, "bot_1"), true, false);

        server.hooks.catchupSent(incident.id, acceptedCatchup(incident.id, "Summary"));
        await settleOutputs(server);

        const [delivery] = server.outputs.list(incident.id);
        expect(delivery.status).toBe("ambiguous");
        expect(slack.received).toHaveLength(1);
        expect(
            server.store
                .listActivity(incident.id)
                .some((a) => /may or may not have been posted/.test(a.message)),
        ).toBe(true);

        const resent = await request(server.apiApp)
            .post(`/api/output-deliveries/${delivery.id}/resend`)
            .send({});
        expect(resent.status).toBe(202);
        await settleOutputs(server);
        expect(slack.received).toHaveLength(2);
        // The same body is sent again.
        expect(slack.received[1].body).toEqual(slack.received[0].body);
        expect(server.outputs.list(incident.id)[0]).toMatchObject({
            status: "delivered",
            attempts: 2,
        });

        const again = await request(server.apiApp)
            .post(`/api/output-deliveries/${delivery.id}/resend`)
            .send({});
        expect(again.status).toBe(409);
    });

    it("marks sends interrupted by a restart as ambiguous", async () => {
        const { slack, discord } = await fakes();
        slack.reply(status(503));
        const server = makeServer({ env: outputEnv(slack, discord) });
        const incident = optIn(server, seedIncident(server, "bot_1"), true, false);

        server.hooks.catchupSent(incident.id, acceptedCatchup(incident.id, "Summary"));
        for (let i = 0; i < 100 && slack.received.length === 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(server.outputs.list(incident.id)[0].status).toBe("pending");

        server.outputs.recoverInterrupted();
        expect(server.outputs.list(incident.id)[0]).toMatchObject({
            status: "ambiguous",
            lastError: expect.stringMatching(/server stopped/),
        });
    });

    it("posts the latest postmortem again on request, once per revision", async () => {
        const { slack, discord } = await fakes();
        const server = makeServer({ env: outputEnv(slack, discord) });
        const incident = optIn(server, seedIncident(server, "bot_1"), false, true);

        const first = server.store.savePostmortem(postmortem(incident.id, 0));
        server.hooks.postmortemSaved(incident.id, first);
        const second = server.store.savePostmortem(postmortem(incident.id, 0));
        server.hooks.postmortemSaved(incident.id, second);
        await settleOutputs(server);
        expect(headlines(discord)).toEqual([
            "Postmortem draft ready: Checkout errors (revision 1)",
        ]);

        const repost = await request(server.apiApp)
            .post(`/api/incidents/${incident.id}/outputs/postmortem`)
            .send({});
        expect(repost.status).toBe(202);
        expect(repost.body.map((d: { deliveryKey: string }) => d.deliveryKey)).toEqual([
            `${incident.id}:discord:postmortem:revision-2`,
        ]);
        await request(server.apiApp)
            .post(`/api/incidents/${incident.id}/outputs/postmortem`)
            .send({});
        await settleOutputs(server);
        expect(headlines(discord)).toEqual([
            "Postmortem draft ready: Checkout errors (revision 1)",
            "Postmortem draft ready: Checkout errors (revision 2)",
        ]);

        const other = seedIncident(server, "bot_2");
        const refused = await request(server.apiApp)
            .post(`/api/incidents/${other.id}/outputs/postmortem`)
            .send({});
        expect(refused.status).toBe(409);
    });
});

describe("replay", () => {
    function replayServer(env: Record<string, string>) {
        return createServer({
            env: loadEnv(env),
            databasePath: ":memory:",
            llm: null,
            llmStatus: { mode: "none", model: null, reason: "not configured" },
            dashboardDir: null,
        });
    }

    it("posts nothing by default, even with webhooks configured", async () => {
        const { slack, discord } = await fakes();
        const app = replayServer({
            SLACK_WEBHOOK_URL: slack.url,
            DISCORD_WEBHOOK_URL: discord.url,
        });
        const incident = await app.replay.runToCompletion();
        await app.outputs.idle();

        expect(incident.state).toBe("completed");
        expect(slack.received).toHaveLength(0);
        expect(discord.received).toHaveLength(0);
    });

    it("with REPLAY_SEND_OUTPUTS=1, posts once per event marked [Simulated], across a repeated bot.done and a regeneration", async () => {
        const { slack, discord } = await fakes();
        const app = replayServer({
            SLACK_WEBHOOK_URL: slack.url,
            DISCORD_WEBHOOK_URL: discord.url,
            REPLAY_SEND_OUTPUTS: "1",
        });
        const incident = await app.replay.runToCompletion();
        await app.outputs.idle();

        // Recall repeats bot.done, and someone regenerates the postmortem.
        const repeat = statusEvent({ botId: `${incident.id}-bot`, code: "done", atSec: 999 });
        app.ingest.apply(incident.id, normalizeRecallEvent(repeat), `${incident.id}-repeat-done`);
        const regenerated = await app.manual.regeneratePostmortem!(incident.id);
        expect(regenerated.revision).toBe(2);
        await app.outputs.idle();

        const expected = [
            "[Simulated] Incident Scribe is recording: Payments API elevated errors",
            "[Simulated] Catch-up posted in the meeting: Payments API elevated errors",
            "[Simulated] Postmortem draft ready: Payments API elevated errors (revision 1)",
        ];
        expect(headlines(slack)).toEqual(expected);
        // Discord escapes every bracket; it still displays "[Simulated]".
        expect(headlines(discord)).toEqual(
            expected.map((line) => line.replace("[Simulated]", "\\[Simulated\\]")),
        );
    });
});

describe("webhook URLs are secrets", () => {
    it("never appear in logs, health, API responses or activity", async () => {
        const { slack, discord } = await fakes();
        // Error bodies that echo the URL must not carry it into diagnostics.
        slack.reply(status(400, `invalid_payload for ${SLACK_PATH}`));
        discord.reply(hangUp);
        const logged: unknown[] = [];
        for (const method of ["log", "info", "warn", "error", "debug"] as const) {
            vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
                logged.push(...args);
            });
        }

        const server = makeServer({ env: outputEnv(slack, discord) });
        server.recall.respond({ status: 201, body: { id: "bot_1" } });
        const created = await request(server.apiApp).post("/api/incidents").send({
            title: "Checkout errors",
            meetingUrl: "https://meet.google.com/abc-defg-hij",
            postToSlack: true,
            postToDiscord: true,
        });
        await server.settle();
        const id = created.body.id as string;
        server.hooks.catchupSent(id, acceptedCatchup(id, "Summary"));
        await settleOutputs(server);

        expect(server.outputs.list(id).map((d) => d.status)).toEqual(["failed", "ambiguous"]);
        expect(server.outputs.list(id)[0].lastError).toContain("[webhook path]");

        const responses = await Promise.all(
            [
                "/api/health",
                "/api/incidents",
                `/api/incidents/${id}`,
                `/api/incidents/${id}/outputs`,
            ].map((path) => request(server.apiApp).get(path)),
        );
        const resent = await request(server.apiApp)
            .post(`/api/output-deliveries/${server.outputs.list(id)[0].id}/resend`)
            .send({});
        await settleOutputs(server);

        const visible = JSON.stringify([
            created.body,
            ...responses.map((r) => r.body),
            resent.body,
            server.store.listActivity(id),
            logged.map((entry) =>
                entry instanceof Error ? `${entry.message} ${entry.stack}` : entry,
            ),
        ]);
        for (const secret of [slack.url, discord.url, SLACK_PATH, DISCORD_PATH, "secret-token"]) {
            expect(visible).not.toContain(secret);
        }
    });

    it("does not echo an invalid URL in the configuration error", () => {
        expect(() => loadEnv({ SLACK_WEBHOOK_URL: "not-a-url-secret-token" })).toThrow(
            /SLACK_WEBHOOK_URL: must be an http\(s\) URL/,
        );
        try {
            loadEnv({ SLACK_WEBHOOK_URL: "not-a-url-secret-token" });
        } catch (error) {
            expect(String(error)).not.toContain("secret-token");
        }
    });
});
