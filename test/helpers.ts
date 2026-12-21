import request from "supertest";
import { createServer, type IncidentScribeServer } from "../src/server/app";
import { loadEnv } from "../src/server/config/env";
import { VirtualScheduler } from "../src/server/lib/clock";
import type { LlmProvider } from "../src/server/llm/provider";
import { signRecallWebhook } from "../src/server/recall/verify";

/**
 * Shared test setup: an in-memory database, simulated time, a fake Recall API
 * and helpers that build signed, Recall-shaped webhook payloads.
 *
 * All names, IDs and secrets here are fictional.
 */

/** A throwaway secret in Recall's format. Not a real credential. */
export const SECRET = `whsec_${Buffer.from("incident-scribe-test-secret-0001").toString("base64")}`;
export const NOW_MS = Date.parse("2026-03-04T10:00:00.000Z");
export const API_KEY = "test-api-key-not-real";

export const TEST_ENV = {
    RECALL_REGION: "us-west-2",
    RECALL_API_KEY: API_KEY,
    RECALL_WEBHOOK_SECRET: SECRET,
    PUBLIC_URL: "https://scribe.example.test/",
    BOT_NAME: "Incident Scribe",
};

// ---------------------------------------------------------------------------
// Fake Recall API
// ---------------------------------------------------------------------------

export interface RecordedRequest {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: unknown;
}

export type FakeResponse = { status: number; body?: unknown; headers?: Record<string, string> };
type Responder = (req: RecordedRequest) => FakeResponse | "network-error";

/** A fetch replacement that answers from a script and records every request. */
export class FakeRecall {
    readonly requests: RecordedRequest[] = [];
    private readonly script: Responder[] = [];
    fallback: Responder = () => ({ status: 500, body: { detail: "unexpected request" } });

    /** Queue the next responses, in order. */
    respond(...responders: (FakeResponse | "network-error" | Responder)[]): this {
        for (const r of responders) this.script.push(typeof r === "function" ? r : () => r);
        return this;
    }

    readonly fetch: typeof fetch = async (input, init) => {
        const headers = Object.fromEntries(
            Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
                k.toLowerCase(),
                v,
            ]),
        );
        const recorded: RecordedRequest = {
            method: init?.method ?? "GET",
            url: String(input),
            headers,
            body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        };
        this.requests.push(recorded);
        const responder = this.script.shift() ?? this.fallback;
        const result = responder(recorded);
        if (result === "network-error") throw new TypeError("fetch failed");
        return new Response(result.body === undefined ? "" : JSON.stringify(result.body), {
            status: result.status,
            headers: result.headers,
        });
    };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface TestServer extends IncidentScribeServer {
    scheduler: VirtualScheduler;
    recall: FakeRecall;
    /** Wait until queued webhooks and background Recall calls are done. */
    settle(): Promise<void>;
}

export function makeServer(
    options: {
        env?: Record<string, string | undefined>;
        recall?: FakeRecall;
        /** A model for live incidents; none (transcript-only) by default. */
        llm?: LlmProvider | null;
    } = {},
): TestServer {
    const scheduler = new VirtualScheduler(NOW_MS);
    const recall = options.recall ?? new FakeRecall();
    const server = createServer({
        env: loadEnv(options.env ?? TEST_ENV),
        databasePath: ":memory:",
        llm: options.llm ?? null,
        llmStatus: { mode: "none", model: null, reason: "not configured in tests" },
        recallFetch: recall.fetch,
        scheduler,
        now: () => NOW_MS,
        dashboardDir: null,
    });
    return {
        ...server,
        scheduler,
        recall,
        async settle() {
            // Background work can wait on the virtual clock (retry delays) and
            // then queue webhooks, so keep advancing until everything is idle.
            for (let i = 0; i < 100; i++) {
                await new Promise((resolve) => setImmediate(resolve));
                if (scheduler.pending > 0) {
                    await scheduler.runAll();
                    continue;
                }
                await server.inbox.idle();
                if (!server.lifecycle.busy) return;
            }
            throw new Error("server did not settle");
        },
    };
}

/** A live incident that already has a bot, as if Create Bot had succeeded earlier. */
export function seedIncident(
    server: IncidentScribeServer,
    botId: string,
    title = "Checkout errors",
) {
    const incident = server.store.createIncident({
        title,
        service: "payments-api",
        severity: "SEV2",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        mode: "live",
        autoCatchup: true,
        analysisMode: "none",
    });
    server.store.setBotId(incident.id, botId);
    return server.store.updateIncident(incident.id, { state: "recording" });
}

// ---------------------------------------------------------------------------
// Signed webhooks
// ---------------------------------------------------------------------------

let nextId = 1;
export function webhookId(): string {
    return `msg_test_${nextId++}`;
}

export function signedHeaders(
    rawBody: string,
    options: { id?: string; timestampS?: number; secret?: string } = {},
) {
    const id = options.id ?? webhookId();
    const timestamp = options.timestampS ?? NOW_MS / 1000;
    return {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signRecallWebhook({
            secret: options.secret ?? SECRET,
            id,
            timestamp,
            rawBody,
        }),
    };
}

export async function postWebhook(
    server: IncidentScribeServer,
    route: "realtime" | "status",
    payload: unknown,
    options: { id?: string; timestampS?: number; secret?: string } = {},
) {
    const rawBody = JSON.stringify(payload);
    return request(server.webhookApp)
        .post(`/webhooks/recall/${route}`)
        .set(signedHeaders(rawBody, options))
        .send(rawBody);
}

// ---------------------------------------------------------------------------
// Recall-shaped payloads (modeled on src/server/recall/schemas.ts)
// ---------------------------------------------------------------------------

export interface FakeParticipant {
    id: number;
    name: string;
    isHost?: boolean;
    /** Google Meet's static_participant_id; null (a guest) when left out. */
    staticId?: string | null;
}

export const ALEX: FakeParticipant = { id: 100, name: "Alex Rivera", isHost: true };
export const SAM: FakeParticipant = { id: 200, name: "Sam Okafor" };

function participantJson(p: FakeParticipant) {
    return {
        id: p.id,
        name: p.name,
        is_host: p.isHost ?? false,
        platform: "desktop",
        extra_data: { google_meet: { static_participant_id: p.staticId ?? null } },
    };
}

function envelope(botId: string, incidentId: string | null) {
    return {
        bot: { id: botId, metadata: incidentId ? { incident_id: incidentId } : {} },
        recording: { id: "rec_test", metadata: {} },
    };
}

export function transcriptEvent(args: {
    botId: string;
    incidentId?: string | null;
    speaker?: FakeParticipant;
    text: string;
    final?: boolean;
    offsetSec?: number;
}) {
    const offset = args.offsetSec ?? 10;
    const start = new Date(NOW_MS + offset * 1000).toISOString();
    return {
        event: args.final === false ? "transcript.partial_data" : "transcript.data",
        data: {
            ...envelope(args.botId, args.incidentId ?? null),
            data: {
                words: args.text.split(" ").map((word, i) => ({
                    text: word,
                    start_timestamp: {
                        relative: offset + i * 0.3,
                        absolute: i === 0 ? start : null,
                    },
                    end_timestamp: { relative: offset + i * 0.3 + 0.2, absolute: null },
                })),
                participant: participantJson(args.speaker ?? ALEX),
            },
        },
    };
}

export function participantEvent(args: {
    botId: string;
    incidentId?: string | null;
    action: "join" | "leave";
    participant: FakeParticipant;
    offsetSec?: number;
}) {
    const offset = args.offsetSec ?? 5;
    return {
        event: `participant_events.${args.action}`,
        data: {
            ...envelope(args.botId, args.incidentId ?? null),
            data: {
                participant: participantJson(args.participant),
                timestamp: {
                    relative: offset,
                    absolute: new Date(NOW_MS + offset * 1000).toISOString(),
                },
                data: null,
            },
        },
    };
}

export function statusEvent(args: {
    botId: string;
    code: string;
    subCode?: string | null;
    /** Seconds after NOW_MS. */
    atSec: number;
    metadata?: Record<string, unknown>;
}) {
    return {
        event: `bot.${args.code}`,
        data: {
            bot: { id: args.botId, metadata: args.metadata ?? {} },
            data: {
                code: args.code,
                sub_code: args.subCode ?? null,
                updated_at: new Date(NOW_MS + args.atSec * 1000).toISOString(),
            },
        },
    };
}
