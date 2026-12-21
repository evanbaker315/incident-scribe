import crypto from "node:crypto";
import { z } from "zod";
import type { Scheduler } from "../lib/clock";
import { normalizeStoredTranscript, type StoredSegment } from "./normalize";
import { StoredTranscriptSchema, TranscriptArtifactSchema } from "./schemas";

/**
 * A small typed client for the Recall.ai endpoints this app calls.
 *
 *   createBot           POST /api/v1/bot/                         send a bot to the meeting
 *   retrieveBot         GET  /api/v1/bot/{id}/                    current bot state
 *   listBotsByIncident  GET  /api/v1/bot/?metadata__incident_id=  find a bot we may have lost track of
 *   sendChatToEveryone  POST /api/v1/bot/{id}/send_chat_message/  post in meeting chat
 *   leaveCall           POST /api/v1/bot/{id}/leave_call/         stop capture
 *   deleteBotMedia      POST /api/v1/bot/{id}/delete_media/       delete what Recall stored for the bot
 *   fetchStoredTranscript  GET /api/v1/transcript/{id}/, then its data.download_url
 *
 * Retries follow Recall's error guidance (https://docs.recall.ai/reference/errors
 * and https://docs.recall.ai/reference/idempotency):
 *
 *   507  no ad-hoc bot free right now: wait Retry-After, or 30 s
 *   429  rate limited: wait Retry-After
 *   409  "Another request with this Idempotency-Key is being processed": back off
 *   502, 503, 504, network error or timeout: outcome unknown, back off and resend
 *
 * Resending after an unknown outcome is only safe because every POST carries an
 * Idempotency-Key: Recall returns the original response instead of acting
 * twice. Create Bot uses the incident ID as its key, so a retried request
 * cannot put two bots in the call. A plain 500 is not retried, because Recall
 * caches it against the key and would return the same 500 again.
 *
 * Waits go through the caller's Scheduler, so tests run the whole retry
 * sequence instantly on a VirtualScheduler.
 *
 * The API key is only ever placed in the Authorization header. It never
 * appears in an error message or a log line.
 */

export interface RecallClientConfig {
    /** e.g. "us-west-2". Part of every API URL. */
    region: string;
    apiKey: string;
    /** Injectable for tests. */
    fetch?: typeof fetch;
    /** Per-request network timeout. */
    requestTimeoutMs?: number;
}

/** Reported before each retry so the dashboard can show "attempt 3 of 10". */
export interface RetryNotice {
    /** The attempt that is about to run (2 for the first retry). */
    attempt: number;
    maxAttempts: number;
    delayMs: number;
    /** HTTP status that caused the retry, or null for a network error. */
    status: number | null;
    reason: string;
}

export interface CallOptions {
    /** Timers for retry waits. Use the incident's scheduler. */
    scheduler: Pick<Scheduler, "setTimer">;
    onRetry?: (notice: RetryNotice) => void;
}

export interface CreateBotInput {
    meetingUrl: string;
    incidentId: string;
    botName: string;
    /** PUBLIC_URL without a trailing slash. Real-time events are sent to /webhooks/recall/realtime under it. */
    publicUrl: string;
    /**
     * Zero data retention: Recall stores no recording media for this call
     * (retention: null). Otherwise media is kept for 24 hours.
     */
    zeroDataRetention?: boolean;
}

const RecallBotSchema = z
    .object({
        id: z.string(),
        metadata: z.record(z.string(), z.unknown()).nullish(),
        status_changes: z
            .array(
                z
                    .object({
                        code: z.string(),
                        sub_code: z.string().nullish(),
                        created_at: z.string().nullish(),
                    })
                    .passthrough(),
            )
            .nullish(),
    })
    .passthrough();
export type RecallBot = z.infer<typeof RecallBotSchema>;

const BotListSchema = z.object({ results: z.array(RecallBotSchema) }).passthrough();

/** A request Recall rejected, or that kept failing until the retries ran out. */
export class RecallApiError extends Error {
    constructor(
        message: string,
        /** HTTP status, or null when no response arrived. */
        readonly status: number | null,
        /** Recall's error code from the response body, e.g. "cannot_command_completed_bot". */
        readonly code: string | null,
    ) {
        super(message);
        this.name = "RecallApiError";
    }
}

/**
 * The Real-time events this app subscribes to. transcript.partial_data is the
 * in-progress text behind live captions; it is shown but never stored.
 */
export const REALTIME_EVENTS = [
    "transcript.data",
    "transcript.partial_data",
    "participant_events.join",
    "participant_events.leave",
    "participant_events.chat_message",
] as const;

/** Posted and pinned by the bot when it joins, so everyone in the call knows it is transcribing. */
export const CAPTURE_NOTICE =
    "Incident Scribe (a Recall.ai bot) is transcribing this call. The transcript is processed by an AI model to build a live incident timeline and summary. Ask the host to remove the bot if you do not want this.";

/**
 * The Create Bot request body. Kept as a plain function so the README and the
 * tests can show exactly what is sent.
 */
export function buildCreateBotRequest(input: CreateBotInput): Record<string, unknown> {
    return {
        meeting_url: input.meetingUrl,
        bot_name: input.botName,
        // Echoed back on every webhook. Used only as a cross-check and to find
        // the bot again with List Bots; webhooks are matched by bot ID.
        metadata: { incident_id: input.incidentId },
        recording_config: {
            transcript: {
                provider: {
                    // Low-latency mode delivers finalized utterances within seconds,
                    // which the live timeline needs. Its text is lowercase and unpunctuated.
                    recallai_streaming: { mode: "prioritize_low_latency", language_code: "en" },
                },
                diarization: { use_separate_streams_when_available: true },
            },
            realtime_endpoints: [
                {
                    type: "webhook",
                    url: `${input.publicUrl}/webhooks/recall/realtime`,
                    events: [...REALTIME_EVENTS],
                },
            ],
            // No video: the recording keeps only transcript, participant events
            // and meeting metadata.
            video_mixed_mp4: null,
            // null is zero data retention, which is not the same as leaving the
            // field out (that applies Recall's default: keep forever). ZDR works
            // with recallai_streaming only in prioritize_low_latency mode with
            // language_code "en", which is what this app uses.
            // https://docs.recall.ai/docs/zero-data-retention
            retention: input.zeroDataRetention ? null : { type: "timed", hours: 24 },
        },
        chat: {
            on_bot_join: { send_to: "everyone", pin: true, message: CAPTURE_NOTICE },
        },
        automatic_leave: {
            waiting_room_timeout: 600,
            everyone_left_timeout: { timeout: 30 },
        },
    };
}

interface RetryPolicy {
    maxAttempts: number;
    /** Resend after a network error or gateway timeout. Only safe for idempotent requests. */
    retryUnknownOutcome: boolean;
}

const CREATE_BOT_POLICY: RetryPolicy = { maxAttempts: 10, retryUnknownOutcome: true };
const DEFAULT_POLICY: RetryPolicy = { maxAttempts: 4, retryUnknownOutcome: true };

const NO_BOT_AVAILABLE_DELAY_MS = 30_000; // Recall's guidance for 507 without Retry-After
const RATE_LIMIT_DELAY_MS = 10_000; // only used if a 429 arrives without Retry-After
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 30_000;

export class RecallClient {
    private readonly baseUrl: string;
    private readonly fetchImpl: typeof fetch;
    private readonly timeoutMs: number;

    constructor(private readonly config: RecallClientConfig) {
        this.baseUrl = `https://${config.region}.recall.ai/api/v1`;
        this.fetchImpl = config.fetch ?? fetch;
        this.timeoutMs = config.requestTimeoutMs ?? 30_000;
    }

    /** Sends a bot to the meeting. The incident ID is the Idempotency-Key, so retries are safe. */
    async createBot(input: CreateBotInput, options: CallOptions): Promise<RecallBot> {
        const body = await this.request("POST", "/bot/", options, CREATE_BOT_POLICY, {
            body: buildCreateBotRequest(input),
            idempotencyKey: input.incidentId,
        });
        return RecallBotSchema.parse(body);
    }

    async retrieveBot(botId: string, options: CallOptions): Promise<RecallBot> {
        const body = await this.request(
            "GET",
            `/bot/${encodeURIComponent(botId)}/`,
            options,
            DEFAULT_POLICY,
        );
        return RecallBotSchema.parse(body);
    }

    /**
     * Bots whose metadata.incident_id matches. Used after a restart to find a
     * bot whose Create Bot response was never stored.
     */
    async listBotsByIncident(incidentId: string, options: CallOptions): Promise<RecallBot[]> {
        const query = new URLSearchParams({ metadata__incident_id: incidentId });
        const body = await this.request("GET", `/bot/?${query}`, options, DEFAULT_POLICY);
        return BotListSchema.parse(body).results;
    }

    /**
     * Posts a message to everyone in the call. A 200 means Recall accepted the
     * request; the bot does not receive its own messages back, so there is no
     * stronger delivery signal.
     */
    async sendChatToEveryone(botId: string, message: string, options: CallOptions): Promise<void> {
        await this.request(
            "POST",
            `/bot/${encodeURIComponent(botId)}/send_chat_message/`,
            options,
            DEFAULT_POLICY,
            // A fresh key per message: retries of this send are deduplicated,
            // but sending the same text again later is a new message.
            { body: { to: "everyone", message }, idempotencyKey: crypto.randomUUID() },
        );
    }

    /** Asks the bot to leave. Recall then sends bot.call_ended with sub_code bot_received_leave_call. */
    async leaveCall(botId: string, options: CallOptions): Promise<void> {
        await this.request(
            "POST",
            `/bot/${encodeURIComponent(botId)}/leave_call/`,
            options,
            DEFAULT_POLICY,
            // A fresh key per stop request: Recall caches responses (errors
            // included) against a key for an hour, so a fixed key would replay
            // an earlier "bot not in call yet" error on a later stop.
            { idempotencyKey: crypto.randomUUID() },
        );
    }

    /**
     * Permanently deletes all recording media Recall stored for the bot
     * (transcript, participant events, any audio or video). Bot metadata and
     * the meeting URL are not recording media and follow separate retention.
     * https://docs.recall.ai/reference/bot_delete_media_create
     */
    async deleteBotMedia(botId: string, options: CallOptions): Promise<void> {
        await this.request(
            "POST",
            `/bot/${encodeURIComponent(botId)}/delete_media/`,
            options,
            DEFAULT_POLICY,
            // Deleting twice has the same effect as deleting once, so a resend
            // after an unknown outcome is safe. A fresh key per request avoids
            // replaying a cached error from an earlier attempt.
            { idempotencyKey: crypto.randomUUID() },
        );
    }

    /**
     * Recall's stored copy of the call's transcript, after transcript.done.
     *
     * Retrieve Transcript returns a pre-signed data.download_url. That URL
     * already carries its own authorization and expires, so it is fetched
     * with a plain GET and no Authorization header: the API key is never
     * sent anywhere but Recall's API. The URL is never logged or shown.
     * https://docs.recall.ai/docs/download-schemas
     */
    async fetchStoredTranscript(
        transcriptId: string,
        options: CallOptions,
    ): Promise<StoredSegment[]> {
        const artifact = TranscriptArtifactSchema.parse(
            await this.request(
                "GET",
                `/transcript/${encodeURIComponent(transcriptId)}/`,
                options,
                DEFAULT_POLICY,
            ),
        );
        const url = artifact.data.download_url;
        if (!url) {
            throw new RecallApiError("Recall's transcript has no download URL yet", null, null);
        }
        if (!url.startsWith("https://")) {
            throw new RecallApiError("Recall's transcript download URL is not HTTPS", null, null);
        }

        let response: Response;
        try {
            response = await this.fetchImpl(url, {
                method: "GET",
                headers: { Accept: "application/json" },
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch (error) {
            const detail = error instanceof Error ? error.name : "unknown error";
            throw new RecallApiError(
                `Could not download Recall's transcript (${detail})`,
                null,
                null,
            );
        }
        if (!response.ok) {
            throw new RecallApiError(
                `Downloading Recall's transcript returned HTTP ${response.status}`,
                response.status,
                null,
            );
        }
        const parsed = StoredTranscriptSchema.safeParse(safeJson(await response.text()));
        if (!parsed.success) {
            throw new RecallApiError(
                "Recall's transcript download did not match the expected shape",
                null,
                null,
            );
        }
        return normalizeStoredTranscript(parsed.data);
    }

    // -----------------------------------------------------------------------

    private async request(
        method: "GET" | "POST",
        path: string,
        options: CallOptions,
        policy: RetryPolicy,
        extra: { body?: unknown; idempotencyKey?: string } = {},
    ): Promise<unknown> {
        for (let attempt = 1; ; attempt++) {
            const outcome = await this.attempt(method, path, extra);
            if (outcome.kind === "ok") return outcome.body;

            const retry = retryDecision(outcome, policy, attempt);
            if (!retry) {
                throw outcome.kind === "error"
                    ? outcome.error
                    : new RecallApiError(
                          `${outcome.message} (${method} ${stripQuery(path)})`,
                          outcome.status,
                          null,
                      );
            }
            if (attempt >= policy.maxAttempts) {
                throw new RecallApiError(
                    `${outcome.kind === "error" ? outcome.error.message : outcome.message}. Gave up after ${attempt} attempts.`,
                    outcome.status,
                    outcome.kind === "error" ? outcome.error.code : null,
                );
            }
            options.onRetry?.({
                attempt: attempt + 1,
                maxAttempts: policy.maxAttempts,
                delayMs: retry.delayMs,
                status: outcome.status,
                reason: outcome.kind === "error" ? outcome.error.message : outcome.message,
            });
            await sleep(options.scheduler, retry.delayMs);
        }
    }

    private async attempt(
        method: string,
        path: string,
        extra: { body?: unknown; idempotencyKey?: string },
    ): Promise<AttemptOutcome> {
        const headers: Record<string, string> = {
            Authorization: this.config.apiKey,
            Accept: "application/json",
        };
        if (extra.body !== undefined) headers["Content-Type"] = "application/json";
        if (extra.idempotencyKey) headers["Idempotency-Key"] = extra.idempotencyKey;

        let response: Response;
        try {
            response = await this.fetchImpl(`${this.baseUrl}${path}`, {
                method,
                headers,
                body: extra.body === undefined ? undefined : JSON.stringify(extra.body),
                // A network timeout, not incident logic, so it uses a real timer.
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch (error) {
            const detail = error instanceof Error ? error.name : "unknown error";
            return {
                kind: "network",
                status: null,
                retryAfterMs: null,
                message: `Could not reach Recall (${detail})`,
            };
        }

        const text = await response.text();
        if (response.ok) {
            return { kind: "ok", body: text ? safeJson(text) : null };
        }

        const { code, detail } = errorDetail(text);
        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
        return {
            kind: "error",
            status: response.status,
            retryAfterMs,
            idempotencyInProgress:
                response.status === 409 &&
                text.includes("Another request with this Idempotency-Key"),
            error: new RecallApiError(
                describeStatus(response.status, method, path, detail),
                response.status,
                code,
            ),
        };
    }
}

type AttemptOutcome =
    | { kind: "ok"; body: unknown }
    | { kind: "network"; status: null; retryAfterMs: null; message: string }
    | {
          kind: "error";
          status: number;
          retryAfterMs: number | null;
          idempotencyInProgress: boolean;
          error: RecallApiError;
      };

function retryDecision(
    outcome: Exclude<AttemptOutcome, { kind: "ok" }>,
    policy: RetryPolicy,
    attempt: number,
): { delayMs: number } | null {
    const backoff = Math.min(BACKOFF_BASE_MS * 2 ** (attempt - 1), BACKOFF_MAX_MS);
    if (outcome.kind === "network") {
        return policy.retryUnknownOutcome ? { delayMs: backoff } : null;
    }
    switch (outcome.status) {
        case 507:
            return { delayMs: outcome.retryAfterMs ?? NO_BOT_AVAILABLE_DELAY_MS };
        case 429:
            return { delayMs: outcome.retryAfterMs ?? RATE_LIMIT_DELAY_MS };
        case 409:
            return outcome.idempotencyInProgress ? { delayMs: backoff } : null;
        case 502:
        case 503:
        case 504:
            return policy.retryUnknownOutcome ? { delayMs: backoff } : null;
        default:
            return null;
    }
}

function describeStatus(status: number, method: string, path: string, detail: string): string {
    const where = `${method} ${stripQuery(path)}`;
    switch (status) {
        case 401:
            return `Recall rejected the API key (HTTP 401, ${where}). Check RECALL_API_KEY and RECALL_REGION.`;
        case 507:
            return "Recall has no bot available right now (HTTP 507)";
        case 429:
            return "Recall rate limit reached (HTTP 429)";
        default:
            return `Recall returned HTTP ${status} for ${where}${detail ? `: ${detail}` : ""}`;
    }
}

/** Pulls Recall's error code and message out of an error body, truncated for display. */
function errorDetail(text: string): { code: string | null; detail: string } {
    const json = safeJson(text) as { code?: unknown; detail?: unknown } | null;
    const code = typeof json?.code === "string" ? json.code : null;
    const detail =
        typeof json?.detail === "string"
            ? json.detail
            : json && typeof json === "object"
              ? JSON.stringify(json)
              : text;
    return { code, detail: detail.slice(0, 300) };
}

/** Retry-After in delay-seconds form, which is what Recall sends. */
function parseRetryAfter(value: string | null): number | null {
    if (value === null) return null;
    const seconds = Number(value);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

function safeJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function stripQuery(path: string): string {
    return path.split("?")[0] ?? path;
}

function sleep(scheduler: Pick<Scheduler, "setTimer">, ms: number): Promise<void> {
    return new Promise((resolve) => {
        scheduler.setTimer(ms, resolve);
    });
}
