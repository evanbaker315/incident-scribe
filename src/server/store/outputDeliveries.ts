import type { OutputDeliverySummary } from "../../shared/api";
import type { Db } from "./db";

/**
 * The output_deliveries table: one row per Slack or Discord message the app
 * decided to send, keyed by a unique delivery key (see schema.sql).
 *
 * The key stops the app from deciding twice; it does not make delivery
 * exactly-once. See src/server/outputs/service.ts.
 */

export type OutputTargetName = OutputDeliverySummary["target"];
export type DeliveryStatus = OutputDeliverySummary["status"];

export interface OutputDelivery extends OutputDeliverySummary {
    /** The rendered request body, sent again unchanged by "Send again". */
    payload: unknown;
    updatedAt: string;
}

export interface NewDelivery {
    incidentId: string;
    target: OutputTargetName;
    event: string;
    deliveryKey: string;
    payload: unknown;
    at: string;
}

export class OutputDeliveryStore {
    constructor(private readonly db: Db) {}

    /**
     * Inserts a pending delivery, or returns null if one with the same key
     * already exists. The unique key makes this check-and-insert atomic.
     */
    insertIfNew(input: NewDelivery): OutputDelivery | null {
        const result = this.db
            .prepare(
                `INSERT INTO output_deliveries (incident_id, target, event, delivery_key, payload,
                    status, attempts, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)
                 ON CONFLICT (delivery_key) DO NOTHING`,
            )
            .run(
                input.incidentId,
                input.target,
                input.event,
                input.deliveryKey,
                JSON.stringify(input.payload),
                input.at,
                input.at,
            );
        return result.changes === 1 ? this.get(Number(result.lastInsertRowid)) : null;
    }

    get(id: number): OutputDelivery | null {
        const row = this.db.prepare("SELECT * FROM output_deliveries WHERE id = ?").get(id) as
            DeliveryRow | undefined;
        return row ? toDelivery(row) : null;
    }

    getByKey(deliveryKey: string): OutputDelivery | null {
        const row = this.db
            .prepare("SELECT * FROM output_deliveries WHERE delivery_key = ?")
            .get(deliveryKey) as DeliveryRow | undefined;
        return row ? toDelivery(row) : null;
    }

    /** Oldest first. All incidents when incidentId is omitted (newest 200). */
    list(incidentId?: string): OutputDelivery[] {
        const rows = (
            incidentId
                ? this.db
                      .prepare("SELECT * FROM output_deliveries WHERE incident_id = ? ORDER BY id")
                      .all(incidentId)
                : this.db
                      .prepare(
                          "SELECT * FROM (SELECT * FROM output_deliveries ORDER BY id DESC LIMIT 200) ORDER BY id",
                      )
                      .all()
        ) as DeliveryRow[];
        return rows.map(toDelivery);
    }

    /** Records the outcome of one attempt. Null if the row is gone (incident deleted). */
    recordAttempt(
        id: number,
        status: DeliveryStatus,
        lastError: string | null,
        at: string,
    ): OutputDelivery | null {
        this.db
            .prepare(
                `UPDATE output_deliveries SET status = ?, attempts = attempts + 1, last_error = ?,
                    updated_at = ? WHERE id = ?`,
            )
            .run(status, lastError, at, id);
        return this.get(id);
    }

    /**
     * Compare-and-set back to pending for a manual "Send again". Only failed
     * or ambiguous deliveries qualify, so a double click sends once.
     */
    reopen(id: number, at: string): OutputDelivery | null {
        const result = this.db
            .prepare(
                `UPDATE output_deliveries SET status = 'pending', updated_at = ?
                 WHERE id = ? AND status IN ('failed', 'ambiguous')`,
            )
            .run(at, id);
        return result.changes === 1 ? this.get(id) : null;
    }

    /**
     * After a restart, a delivery left pending may or may not have gone out.
     * It becomes ambiguous so a person decides whether to send it again.
     */
    markInterruptedAmbiguous(at: string): number {
        return this.db
            .prepare(
                `UPDATE output_deliveries SET status = 'ambiguous', updated_at = ?,
                    last_error = 'The server stopped while this was being sent. It may or may not have been posted.'
                 WHERE status = 'pending'`,
            )
            .run(at).changes;
    }
}

/** The API shape: everything except the stored payload. */
export function toDeliverySummary(delivery: OutputDelivery): OutputDeliverySummary {
    return {
        id: delivery.id,
        incidentId: delivery.incidentId,
        target: delivery.target,
        event: delivery.event,
        deliveryKey: delivery.deliveryKey,
        status: delivery.status,
        attempts: delivery.attempts,
        lastError: delivery.lastError,
        createdAt: delivery.createdAt,
    };
}

interface DeliveryRow {
    id: number;
    incident_id: string;
    target: OutputTargetName;
    event: string;
    delivery_key: string;
    payload: string;
    status: DeliveryStatus;
    attempts: number;
    last_error: string | null;
    created_at: string;
    updated_at: string;
}

function toDelivery(row: DeliveryRow): OutputDelivery {
    return {
        id: row.id,
        incidentId: row.incident_id,
        target: row.target,
        event: row.event,
        deliveryKey: row.delivery_key,
        payload: JSON.parse(row.payload) as unknown,
        status: row.status,
        attempts: row.attempts,
        lastError: row.last_error,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}
