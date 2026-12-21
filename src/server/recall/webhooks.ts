import express, { type Router } from "express";
import type { Ingest } from "../incidents/ingest";
import type { SqliteIncidentStore } from "../store/incidentStore";
import type { WebhookEvent, WebhookEventStore, WebhookRoute } from "../store/webhookEvents";
import { incidentIdFromMetadata, normalizeRecallEvent } from "./normalize";
import { type HeaderBag, verifyRecallWebhook, WebhookVerificationError } from "./verify";

/**
 * Step 1 of the flow: receiving Recall webhooks.
 *
 *   POST /webhooks/recall/realtime  Real-time events configured on each bot
 *                                   (transcript.data, participant join/leave, chat)
 *   POST /webhooks/recall/status    Lifecycle events from the endpoint configured
 *                                   in the Recall dashboard (bot.*, recording.*,
 *                                   transcript.*), for every bot in the workspace
 *
 * Both routes do the same thing, in this order:
 *
 *   1. Verify the signature on the raw body. On failure: 401, store nothing.
 *   2. Store the event as `pending`, keyed by webhook-id. Already stored? It is
 *      a retry: 200 and stop.
 *   3. Respond 200. Recall only needs to know we have it.
 *   4. Process it: match the bot to an incident, then ingest. Events for one
 *      bot run one at a time, in arrival order, so transcript order holds.
 *
 * Partial transcripts (transcript.partial_data, live caption text) are the one
 * exception to step 2: they arrive several times a second, are replaced by
 * the final transcript a moment later, and are useless after that, so they
 * are verified but never stored. A small in-memory list of recent webhook-ids
 * drops Recall's retries instead.
 *
 * Matching uses the bot ID saved from Create Bot. An event for a bot this app
 * does not know is stored as `unmatched` and never attached to anything: the
 * status endpoint receives events for every bot in the workspace, including
 * bots other apps created. When this app later stores a bot ID (Create Bot can
 * return after the first webhook arrives), that bot's unmatched events are
 * processed again.
 */

const MAX_ATTEMPTS = 3;

/** Partial transcripts are verified but not stored: see the note above. */
const PARTIAL_TRANSCRIPT = "transcript.partial_data";
/** How many partial webhook-ids to remember for dropping retries. */
const RECENT_PARTIALS = 5_000;

export interface WebhookInboxDeps {
    events: WebhookEventStore;
    store: SqliteIncidentStore;
    ingest: Ingest;
    /** RECALL_WEBHOOK_SECRET (whsec_...). Empty when not configured: every request is then rejected. */
    secret: string;
    /** Wall-clock ms. Injectable so tests can sign requests at a fixed time. */
    now?: () => number;
    /** Counts signature failures per route for the diagnostics page. */
    rejections?: { recordSignatureRejection(route: WebhookRoute, at: string): void };
}

export type ReceiveResult =
    | {
          status: 200;
          webhookId: string;
          duplicate: boolean;
          /** The parsed body of a partial transcript, which was not stored. */
          partial?: unknown;
      }
    | { status: 400 | 401; error: string };

export class RecallWebhookInbox {
    private readonly queue = new KeyedQueue();
    private readonly recentPartials = new RecentIds(RECENT_PARTIALS);
    private readonly now: () => number;

    constructor(private readonly deps: WebhookInboxDeps) {
        this.now = deps.now ?? (() => Date.now());
    }

    /**
     * Steps 1 and 2: verify and store. Synchronous, so the caller can respond
     * as soon as it returns, then call enqueue().
     */
    receive(route: WebhookRoute, headers: HeaderBag, rawBody: string): ReceiveResult {
        let webhookId: string;
        try {
            webhookId = verifyRecallWebhook({
                secret: this.deps.secret,
                headers,
                rawBody,
                nowMs: this.now(),
            }).id;
        } catch (error) {
            // verify.ts never puts the secret or the signature in its messages.
            const reason =
                error instanceof WebhookVerificationError ? error.message : "verification failed";
            console.warn(`[webhooks] rejected /webhooks/recall/${route}: ${reason}`);
            this.deps.store.addActivity({
                incidentId: null,
                level: "warn",
                source: "recall",
                message: `Rejected a webhook on /webhooks/recall/${route}: ${reason}`,
            });
            this.deps.rejections?.recordSignatureRejection(
                route,
                new Date(this.now()).toISOString(),
            );
            return { status: 401, error: "invalid signature" };
        }

        let body: unknown;
        try {
            body = JSON.parse(rawBody);
        } catch {
            return { status: 400, error: "body is not JSON" };
        }

        if (eventName(body) === PARTIAL_TRANSCRIPT) {
            const fresh = this.recentPartials.add(webhookId);
            return { status: 200, webhookId, duplicate: !fresh, partial: body };
        }

        const inserted = this.deps.events.insertPending({
            webhookId,
            route,
            eventType: eventName(body),
            botId: normalizeRecallEvent(body).botId || null,
            body: rawBody,
            receivedAt: new Date(this.now()).toISOString(),
        });
        return { status: 200, webhookId, duplicate: !inserted };
    }

    /** Step 4, in the background: queue a stored event for processing. */
    enqueue(webhookId: string): Promise<void> {
        const event = this.deps.events.get(webhookId);
        if (!event) return Promise.resolve();
        return this.queue.run(queueKey(event.botId), () => this.process(webhookId));
    }

    /**
     * Shows a verified partial transcript as a live caption. Runs on the
     * bot's queue so it keeps its place relative to the final transcripts.
     */
    enqueuePartial(webhookId: string, body: unknown): Promise<void> {
        const event = normalizeRecallEvent(body);
        // An unparseable partial is dropped quietly: one arrives several times
        // a second, and the final transcript that follows is what counts.
        if (event.kind !== "transcript" || event.final) return Promise.resolve();
        return this.queue.run(queueKey(event.botId), () => {
            const incident = this.deps.store.findIncidentByBotId(event.botId);
            if (!incident) return;
            const claimed = incidentIdFromMetadata(botMetadata(body));
            if (claimed !== null && claimed !== incident.id) return;
            this.deps.ingest.apply(incident.id, event, webhookId);
        });
    }

    /** On startup: process everything that was stored but not finished, oldest first. */
    async resumePending(): Promise<void> {
        const pending = this.deps.events.listPending();
        if (pending.length > 0) {
            console.log(`[webhooks] resuming ${pending.length} pending event(s)`);
        }
        await Promise.all(pending.map((event) => this.enqueue(event.webhookId)));
    }

    /**
     * Called once a bot ID is linked to an incident. Runs on the bot's queue,
     * after anything already queued for it, so an event that was mid-flight
     * when the ID was stored is either matched then or picked up here.
     */
    reprocessUnmatched(botId: string): Promise<void> {
        return this.queue.run(queueKey(botId), () => {
            for (const event of this.deps.events.listUnmatchedForBot(botId)) {
                this.deps.events.requeue(event.webhookId);
                this.process(event.webhookId);
            }
        });
    }

    /** Resolves once every queued event has been processed. */
    idle(): Promise<void> {
        return this.queue.idle();
    }

    // -----------------------------------------------------------------------

    private process(webhookId: string): void {
        const { events } = this.deps;
        const event = events.get(webhookId);
        // Exactly once: an event finished by an earlier run is never applied again.
        if (!event || event.status !== "pending") return;

        // Attempts are counted before each try, so an event that crashes the
        // whole process still runs out of attempts across restarts.
        let lastError = event.lastError ?? "ran out of attempts";
        while (events.recordAttempt(webhookId) <= MAX_ATTEMPTS) {
            try {
                this.apply(event);
                return;
            } catch (error) {
                lastError = error instanceof Error ? error.message : String(error);
                console.error(`[webhooks] processing ${event.eventType} failed`, error);
                events.recordError(webhookId, lastError);
            }
        }
        this.giveUp(event, lastError);
    }

    private apply(event: WebhookEvent): void {
        const { events, store, ingest } = this.deps;
        const at = new Date(this.now()).toISOString();

        if (!event.botId) {
            // Nothing in the payload ties it to a bot, so it cannot belong to an incident.
            events.markProcessed(event.webhookId, null, at);
            return;
        }

        const incident = store.findIncidentByBotId(event.botId);
        if (!incident) {
            events.markUnmatched(event.webhookId, `No incident has bot ${event.botId}`, at);
            return;
        }

        const body: unknown = JSON.parse(event.body);
        // The bot ID decides the match. metadata.incident_id is only a sanity
        // check that the bot really was created for this incident.
        const claimed = incidentIdFromMetadata(botMetadata(body));
        if (claimed !== null && claimed !== incident.id) {
            const reason = `Bot ${event.botId} belongs to incident ${incident.id} but its metadata says ${claimed}`;
            events.markUnmatched(event.webhookId, reason, at);
            store.addActivity({
                incidentId: incident.id,
                level: "warn",
                source: "recall",
                message: reason,
            });
            return;
        }

        ingest.apply(incident.id, normalizeRecallEvent(body), event.webhookId);
        // Kept for the diagnostics trace: which state change this event caused.
        const after = store.getIncident(incident.id)?.state ?? incident.state;
        const stateChange = after !== incident.state ? `${incident.state} → ${after}` : null;
        events.markProcessed(event.webhookId, incident.id, at, stateChange);
    }

    private giveUp(event: WebhookEvent, error: string): void {
        const at = new Date(this.now()).toISOString();
        this.deps.events.markFailed(event.webhookId, error, at);
        const incident = event.botId ? this.deps.store.findIncidentByBotId(event.botId) : null;
        this.deps.store.addActivity({
            incidentId: incident?.id ?? null,
            level: "error",
            source: "recall",
            message: `Could not process a ${event.eventType} webhook after ${MAX_ATTEMPTS} attempts: ${error}`,
        });
    }
}

/** Express routes for both webhook URLs. Mounted only on the public webhook listener. */
export function createRecallWebhookRouter(inbox: RecallWebhookInbox): Router {
    const router = express.Router();
    // Raw bytes, whatever the content type: the signature covers the exact body.
    // No decompression: Recall sends plain JSON, and an unauthenticated
    // request should not get the server to inflate anything before the
    // signature is checked.
    const rawBody = express.raw({ type: () => true, limit: "2mb", inflate: false });

    for (const route of ["realtime", "status"] as const) {
        router.post(`/webhooks/recall/${route}`, rawBody, (req, res) => {
            const text = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
            const result = inbox.receive(route, req.headers, text);
            if (result.status !== 200) {
                res.status(result.status).json({ error: result.error });
                return;
            }
            res.status(200).json({ ok: true });
            // Process after responding: Recall waits on our response, not on our work.
            if (result.duplicate) return;
            if (result.partial !== undefined)
                void inbox.enqueuePartial(result.webhookId, result.partial);
            else void inbox.enqueue(result.webhookId);
        });
    }
    return router;
}

// ---------------------------------------------------------------------------

/**
 * Runs tasks one at a time per key, in the order they were added. Different
 * keys run independently. Tasks never reject the chain: an error is logged
 * and the next task still runs.
 */
class KeyedQueue {
    private readonly tails = new Map<string, Promise<void>>();

    run(key: string, task: () => void | Promise<void>): Promise<void> {
        const previous = this.tails.get(key) ?? Promise.resolve();
        const next = previous.then(task).catch((error) => {
            console.error(`[webhooks] queued task for ${key} failed`, error);
        });
        this.tails.set(key, next);
        void next.then(() => {
            if (this.tails.get(key) === next) this.tails.delete(key);
        });
        return next;
    }

    async idle(): Promise<void> {
        while (this.tails.size > 0) {
            await Promise.all(this.tails.values());
        }
    }
}

/**
 * A bounded set of recently seen IDs, oldest dropped first. Enough to catch a
 * retry, which Recall sends within minutes, without growing forever.
 */
class RecentIds {
    private readonly ids = new Set<string>();

    constructor(private readonly capacity: number) {}

    /** Returns false if the ID was already seen. */
    add(id: string): boolean {
        if (this.ids.has(id)) return false;
        this.ids.add(id);
        if (this.ids.size > this.capacity) {
            const oldest = this.ids.values().next().value;
            if (oldest !== undefined) this.ids.delete(oldest);
        }
        return true;
    }
}

/** One queue per bot, which means one per incident. */
function queueKey(botId: string | null): string {
    return botId ?? "(no bot)";
}

function eventName(body: unknown): string {
    const event = (body as { event?: unknown } | null)?.event;
    return typeof event === "string" ? event : "unknown";
}

/** data.bot.metadata, present on both real-time and status payloads. */
function botMetadata(body: unknown): Record<string, unknown> {
    const metadata = (body as { data?: { bot?: { metadata?: unknown } } } | null)?.data?.bot
        ?.metadata;
    return metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : {};
}
