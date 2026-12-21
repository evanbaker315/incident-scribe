import type {
    ModelCallSummary,
    OutputDeliverySummary,
    WebhookEventSummary,
} from "../../shared/api";
import { OutputDeliverySummarySchema } from "../../shared/api";
import type { ModelCallRecord, ModelCallRecorder } from "../llm/recording";
import type { Db } from "./db";
import type { WebhookEventStatus, WebhookRoute } from "./webhookEvents";

/**
 * Reads and writes for the developer diagnostics page: model calls, analysis
 * batches, signature rejections, and read-only views of the webhook inbox.
 *
 * Kept apart from the incident store so the workflow's own storage code stays
 * as short as it was; nothing in the workflow reads from here.
 */

/** A stored webhook as diagnostics sees it. `body` is null once the payload has expired. */
export interface StoredWebhook extends WebhookEventSummary {
    body: string | null;
    stateChange: string | null;
}

export interface AnalysisBatch {
    batch: number;
    kind: "live" | "rebuild";
    analysisRevision: number;
    utteranceIds: string[];
    modelCallId: number | null;
    createdAt: string;
}

/** A finalized utterance joined to the webhook that delivered it. */
export interface DeliveredUtterance {
    seq: number;
    startedAt: string;
    startOffsetSec: number | null;
    endOffsetSec: number | null;
    receivedAt: string;
}

export class DiagnosticsStore implements ModelCallRecorder {
    constructor(private readonly db: Db) {}

    // -----------------------------------------------------------------------
    // Model calls
    // -----------------------------------------------------------------------

    recordModelCall(call: ModelCallRecord): number | null {
        // A call can finish after its incident was deleted; there is nothing to attach it to.
        if (call.incidentId && !this.incidentExists(call.incidentId)) return null;
        const result = this.db
            .prepare(
                `INSERT INTO model_calls (incident_id, purpose, model, started_at, duration_ms,
                    input_tokens, output_tokens, outcome, error_class)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                call.incidentId,
                call.purpose,
                call.model,
                call.startedAt,
                call.durationMs,
                call.inputTokens,
                call.outputTokens,
                call.outcome,
                call.errorClass,
            );
        return Number(result.lastInsertRowid);
    }

    /** Oldest first for one incident; newest `limit` across all incidents otherwise. */
    listModelCalls(incidentId: string | null, limit = 200): ModelCallSummary[] {
        const rows = (
            incidentId
                ? this.db
                      .prepare("SELECT * FROM model_calls WHERE incident_id = ? ORDER BY id")
                      .all(incidentId)
                : this.db
                      .prepare(
                          "SELECT * FROM (SELECT * FROM model_calls ORDER BY id DESC LIMIT ?) ORDER BY id",
                      )
                      .all(limit)
        ) as ModelCallRow[];
        return rows.map(toModelCall);
    }

    getModelCall(id: number): ModelCallSummary | null {
        const row = this.db.prepare("SELECT * FROM model_calls WHERE id = ?").get(id) as
            ModelCallRow | undefined;
        return row ? toModelCall(row) : null;
    }

    // -----------------------------------------------------------------------
    // Analysis batches
    // -----------------------------------------------------------------------

    listBatches(incidentId: string): AnalysisBatch[] {
        const rows = this.db
            .prepare("SELECT * FROM analysis_batches WHERE incident_id = ? ORDER BY batch")
            .all(incidentId) as BatchRow[];
        return rows.map((row) => ({
            batch: row.batch,
            kind: row.kind,
            analysisRevision: row.analysis_revision,
            utteranceIds: JSON.parse(row.utterance_ids) as string[],
            modelCallId: row.model_call_id,
            createdAt: row.created_at,
        }));
    }

    // -----------------------------------------------------------------------
    // Signature rejections
    // -----------------------------------------------------------------------

    recordSignatureRejection(route: WebhookRoute, at: string): void {
        this.db
            .prepare(
                `INSERT INTO signature_rejections (route, count, last_at) VALUES (?, 1, ?)
                 ON CONFLICT (route) DO UPDATE SET count = count + 1, last_at = excluded.last_at`,
            )
            .run(route, at);
    }

    signatureRejections(): Record<WebhookRoute, number> {
        const rows = this.db.prepare("SELECT route, count FROM signature_rejections").all() as {
            route: WebhookRoute;
            count: number;
        }[];
        const counts: Record<WebhookRoute, number> = { realtime: 0, status: 0 };
        for (const row of rows) counts[row.route] = row.count;
        return counts;
    }

    // -----------------------------------------------------------------------
    // Webhook inbox (read-only)
    // -----------------------------------------------------------------------

    getWebhook(webhookId: string): StoredWebhook | null {
        const row = this.db
            .prepare("SELECT * FROM webhook_events WHERE webhook_id = ?")
            .get(webhookId) as WebhookRow | undefined;
        return row ? toStoredWebhook(row) : null;
    }

    /**
     * Every event for an incident in arrival order, including events for its
     * bot that were never matched (they carry no incident ID).
     */
    listWebhooksForIncident(incidentId: string, botId: string | null): StoredWebhook[] {
        const rows = this.db
            .prepare(
                "SELECT * FROM webhook_events WHERE incident_id = ? OR bot_id = ? ORDER BY arrival",
            )
            .all(incidentId, botId ?? "") as WebhookRow[];
        return rows.map(toStoredWebhook);
    }

    /** The newest `limit` events across all incidents, newest first. */
    listRecentWebhooks(limit = 200): StoredWebhook[] {
        const rows = this.db
            .prepare("SELECT * FROM webhook_events ORDER BY arrival DESC LIMIT ?")
            .all(limit) as WebhookRow[];
        return rows.map(toStoredWebhook);
    }

    countUnmatched(): number {
        const row = this.db
            .prepare("SELECT COUNT(*) AS n FROM webhook_events WHERE status = 'unmatched'")
            .get() as { n: number };
        return row.n;
    }

    // -----------------------------------------------------------------------
    // Lookups across the incident tables
    // -----------------------------------------------------------------------

    /** The utterance seq a webhook became, if it became one. */
    utteranceSeqForSource(sourceId: string): number | null {
        const row = this.db
            .prepare("SELECT seq FROM utterances WHERE source_id = ?")
            .get(sourceId) as { seq: number } | undefined;
        return row?.seq ?? null;
    }

    chatMessageForSource(sourceId: string): boolean {
        return this.db.prepare("SELECT 1 FROM chat_messages WHERE source_id = ?").get(sourceId)
            ? true
            : false;
    }

    /** Finalized utterances that arrived by webhook (recovered ones have no webhook). */
    listDeliveredUtterances(incidentId: string): DeliveredUtterance[] {
        const rows = this.db
            .prepare(
                `SELECT u.seq, u.started_at, u.start_offset_sec, u.end_offset_sec, w.received_at
                 FROM utterances u JOIN webhook_events w ON w.webhook_id = u.source_id
                 WHERE u.incident_id = ? ORDER BY u.seq`,
            )
            .all(incidentId) as {
            seq: number;
            started_at: string;
            start_offset_sec: number | null;
            end_offset_sec: number | null;
            received_at: string;
        }[];
        return rows.map((row) => ({
            seq: row.seq,
            startedAt: row.started_at,
            startOffsetSec: row.start_offset_sec,
            endOffsetSec: row.end_offset_sec,
            receivedAt: row.received_at,
        }));
    }

    /**
     * Slack and Discord deliveries, when the outputs feature is present. Rows
     * that do not match the shared contract are skipped rather than failing
     * the page.
     */
    listOutputs(incidentId: string | null, limit = 200): OutputDeliverySummary[] {
        if (!this.tableExists("output_deliveries")) return [];
        const rows = (
            incidentId
                ? this.db
                      .prepare("SELECT * FROM output_deliveries WHERE incident_id = ? ORDER BY id")
                      .all(incidentId)
                : this.db
                      .prepare("SELECT * FROM output_deliveries ORDER BY id DESC LIMIT ?")
                      .all(limit)
        ) as Record<string, unknown>[];
        return rows.flatMap((row) => {
            const parsed = OutputDeliverySummarySchema.safeParse({
                id: row.id,
                incidentId: row.incident_id,
                target: row.target,
                event: row.event,
                deliveryKey: row.delivery_key,
                status: row.status,
                attempts: row.attempts,
                lastError: row.last_error ?? null,
                createdAt: row.created_at,
            });
            return parsed.success ? [parsed.data] : [];
        });
    }

    // -----------------------------------------------------------------------

    private incidentExists(id: string): boolean {
        return this.db.prepare("SELECT 1 FROM incidents WHERE id = ?").get(id) !== undefined;
    }

    private tableExists(name: string): boolean {
        return (
            this.db
                .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
                .get(name) !== undefined
        );
    }
}

interface ModelCallRow {
    id: number;
    incident_id: string | null;
    purpose: ModelCallSummary["purpose"];
    model: string;
    started_at: string;
    duration_ms: number;
    input_tokens: number | null;
    output_tokens: number | null;
    outcome: ModelCallSummary["outcome"];
    error_class: string | null;
}

function toModelCall(row: ModelCallRow): ModelCallSummary {
    return {
        id: row.id,
        incidentId: row.incident_id,
        purpose: row.purpose,
        model: row.model,
        startedAt: row.started_at,
        durationMs: row.duration_ms,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        outcome: row.outcome,
        errorClass: row.error_class,
    };
}

interface BatchRow {
    batch: number;
    kind: "live" | "rebuild";
    analysis_revision: number;
    utterance_ids: string;
    model_call_id: number | null;
    created_at: string;
}

/**
 * SELECT * on purpose: `state_change` and `body_expired_at` are added by
 * migrations, and a column that is not there yet simply reads as undefined.
 */
interface WebhookRow {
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
    state_change?: string | null;
    /** Set by retention cleanup, which replaces the body with {"expired":true}. */
    body_expired_at?: string | null;
}

function toStoredWebhook(row: WebhookRow): StoredWebhook {
    const expired = isExpired(row);
    return {
        webhookId: row.webhook_id,
        arrival: row.arrival,
        route: row.route,
        event: row.event_type,
        botId: row.bot_id,
        incidentId: row.incident_id,
        status: row.status,
        attempts: row.attempts,
        lastError: row.last_error,
        receivedAt: row.received_at,
        processedAt: row.processed_at,
        payloadExpired: expired,
        body: expired ? null : row.body,
        stateChange: row.state_change ?? null,
    };
}

/** Expired either by the column, or by the placeholder body when the column is missing. */
function isExpired(row: WebhookRow): boolean {
    if (row.body_expired_at) return true;
    if (row.body.length > 64) return false;
    try {
        const parsed = JSON.parse(row.body) as { expired?: unknown } | null;
        return parsed?.expired === true;
    } catch {
        return false;
    }
}
