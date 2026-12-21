import type { Db } from "./db";

/**
 * The durable inbox for verified Recall webhooks.
 *
 * Every verified request is written here as `pending` before the server
 * responds 200, so an event survives a crash between acknowledgement and
 * processing. The webhook-id is UNIQUE, which is what makes Recall's retries
 * harmless: a second delivery of the same message is simply not inserted.
 */

export type WebhookEventStatus = "pending" | "processed" | "unmatched" | "failed";

/** What an expired body is replaced with. The row, and so its webhook-id, stays. */
export const EXPIRED_BODY = JSON.stringify({ expired: true });
export type WebhookRoute = "realtime" | "status";

export interface WebhookEvent {
    arrival: number;
    webhookId: string;
    route: WebhookRoute;
    eventType: string;
    botId: string | null;
    body: string;
    status: WebhookEventStatus;
    attempts: number;
    lastError: string | null;
    incidentId: string | null;
    receivedAt: string;
    processedAt: string | null;
    /** Set once the body was replaced by EXPIRED_BODY. */
    bodyExpiredAt: string | null;
}

export interface NewWebhookEvent {
    webhookId: string;
    route: WebhookRoute;
    eventType: string;
    botId: string | null;
    body: string;
    receivedAt: string;
}

export class WebhookEventStore {
    constructor(private readonly db: Db) {}

    /** Returns false when this webhook-id was already stored (a retry from Recall). */
    insertPending(event: NewWebhookEvent): boolean {
        const result = this.db
            .prepare(
                `INSERT INTO webhook_events (webhook_id, route, event_type, bot_id, body, status, received_at)
                 VALUES (?, ?, ?, ?, ?, 'pending', ?)
                 ON CONFLICT (webhook_id) DO NOTHING`,
            )
            .run(
                event.webhookId,
                event.route,
                event.eventType,
                event.botId,
                event.body,
                event.receivedAt,
            );
        return result.changes === 1;
    }

    get(webhookId: string): WebhookEvent | null {
        const row = this.db
            .prepare("SELECT * FROM webhook_events WHERE webhook_id = ?")
            .get(webhookId) as WebhookEventRow | undefined;
        return row ? toWebhookEvent(row) : null;
    }

    /** Oldest first, so a restart processes events in the order Recall sent them. */
    listPending(): WebhookEvent[] {
        const rows = this.db
            .prepare("SELECT * FROM webhook_events WHERE status = 'pending' ORDER BY arrival")
            .all() as WebhookEventRow[];
        return rows.map(toWebhookEvent);
    }

    listUnmatchedForBot(botId: string): WebhookEvent[] {
        const rows = this.db
            .prepare(
                `SELECT * FROM webhook_events
                 WHERE status = 'unmatched' AND bot_id = ? AND body_expired_at IS NULL
                 ORDER BY arrival`,
            )
            .all(botId) as WebhookEventRow[];
        return rows.map(toWebhookEvent);
    }

    /** Events for this bot that have not been applied yet. The finalizer waits for zero. */
    countPendingForBot(botId: string): number {
        const row = this.db
            .prepare(
                "SELECT COUNT(*) AS n FROM webhook_events WHERE status = 'pending' AND bot_id = ?",
            )
            .get(botId) as { n: number };
        return row.n;
    }

    /** Counts an attempt before it runs, so an event that crashes the process still runs out of attempts. */
    recordAttempt(webhookId: string): number {
        this.db
            .prepare("UPDATE webhook_events SET attempts = attempts + 1 WHERE webhook_id = ?")
            .run(webhookId);
        return this.get(webhookId)?.attempts ?? 0;
    }

    /** Puts an unmatched event back in the queue with a fresh set of attempts. */
    requeue(webhookId: string): void {
        this.db
            .prepare(
                "UPDATE webhook_events SET status = 'pending', attempts = 0, last_error = NULL WHERE webhook_id = ?",
            )
            .run(webhookId);
    }

    /**
     * @param stateChange for diagnostics: the incident state change this event
     *   applied, e.g. "joining → waiting_room". null when it changed nothing.
     */
    markProcessed(
        webhookId: string,
        incidentId: string | null,
        at: string,
        stateChange: string | null = null,
    ): void {
        this.setStatus(webhookId, "processed", { incidentId, at, error: null });
        this.db
            .prepare("UPDATE webhook_events SET state_change = ? WHERE webhook_id = ?")
            .run(stateChange, webhookId);
    }

    markUnmatched(webhookId: string, reason: string, at: string): void {
        this.setStatus(webhookId, "unmatched", { incidentId: null, at, error: reason });
    }

    /** Records the error; the event stays pending until it runs out of attempts. */
    recordError(webhookId: string, error: string): void {
        this.db
            .prepare("UPDATE webhook_events SET last_error = ? WHERE webhook_id = ?")
            .run(error, webhookId);
    }

    markFailed(webhookId: string, error: string, at: string): void {
        this.setStatus(webhookId, "failed", { incidentId: null, at, error });
    }

    /**
     * Replaces the bodies of unmatched events received before
     * `unmatchedBefore`, and of processed and failed events received before
     * `processedBefore`, with EXPIRED_BODY. Pending events keep theirs: startup
     * recovery replays them from the body. Returns how many bodies were expired.
     */
    expireBodies(args: { unmatchedBefore: string; processedBefore: string; at: string }): number {
        return this.db
            .prepare(
                `UPDATE webhook_events SET body = ?, body_expired_at = ?
                 WHERE body_expired_at IS NULL
                   AND ((status = 'unmatched' AND received_at < ?)
                     OR (status IN ('processed', 'failed') AND received_at < ?))`,
            )
            .run(EXPIRED_BODY, args.at, args.unmatchedBefore, args.processedBefore).changes;
    }

    private setStatus(
        webhookId: string,
        status: WebhookEventStatus,
        args: { incidentId: string | null; at: string; error: string | null },
    ): void {
        this.db
            .prepare(
                `UPDATE webhook_events SET status = ?, incident_id = COALESCE(?, incident_id),
                    processed_at = ?, last_error = ?
                 WHERE webhook_id = ?`,
            )
            .run(status, args.incidentId, args.at, args.error, webhookId);
    }
}

interface WebhookEventRow {
    arrival: number;
    webhook_id: string;
    route: WebhookRoute;
    event_type: string;
    bot_id: string | null;
    body: string;
    status: WebhookEventStatus;
    attempts: number;
    last_error: string | null;
    incident_id: string | null;
    received_at: string;
    processed_at: string | null;
    body_expired_at: string | null;
}

function toWebhookEvent(row: WebhookEventRow): WebhookEvent {
    return {
        arrival: row.arrival,
        webhookId: row.webhook_id,
        route: row.route,
        eventType: row.event_type,
        botId: row.bot_id,
        body: row.body,
        status: row.status,
        attempts: row.attempts,
        lastError: row.last_error,
        incidentId: row.incident_id,
        receivedAt: row.received_at,
        processedAt: row.processed_at,
        bodyExpiredAt: row.body_expired_at,
    };
}
