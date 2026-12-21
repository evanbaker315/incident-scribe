import type {
    EventTrace,
    GlobalDiagnostics,
    IncidentDiagnostics,
    WebhookEventSummary,
    WebhookPayload,
} from "../../shared/api";
import type { Incident } from "../../shared/domain";
import { buildCreateBotCurl } from "../recall/createBotCurl";
import { normalizeRecallEvent, type RecallInbound } from "../recall/normalize";
import { countWords, initials, redactPayload, type RedactOptions } from "../recall/redact";
import type {
    DeliveredUtterance,
    DiagnosticsStore,
    StoredWebhook,
} from "../store/diagnosticsStore";
import type { SqliteIncidentStore } from "../store/incidentStore";

/**
 * Developer diagnostics: what happened to each webhook, each model call and
 * each analysis batch, assembled from what the app already stores.
 *
 * The headline is the event trace: one webhook's journey through the code,
 * in the same order as "Follow one event through the code" in the README.
 *
 *   transcript.data   msg_3NnT…
 *     ✓ Signature verified      /webhooks/recall/realtime
 *     ✓ Stored                  pending → processed, 1 attempt
 *     ✓ Normalized              finalized utterance, J.L.
 *     ✓ Added as U14            speech end → received: 1.1 s
 *     ✓ Analyzed in batch #5    live, revision 5, claude-haiku-5-5, 2.9 s
 *     ✓ Cited by timeline T6, action A3
 *
 * Everything shown is screen-share safe: names are initials, transcript and
 * chat text are word counts, and raw payloads are redacted unless one event
 * is explicitly revealed.
 */

export interface DiagnosticsDeps {
    store: DiagnosticsStore;
    incidents: SqliteIncidentStore;
    redact: RedactOptions;
    /** RECALL_REGION, for the copied Create Bot command. Not a secret. */
    region: string | null;
    botName: string;
}

type Step = EventTrace["steps"][number];

export class Diagnostics {
    constructor(private readonly deps: DiagnosticsDeps) {}

    global(): GlobalDiagnostics {
        const { store } = this.deps;
        return {
            webhooks: store.listRecentWebhooks().map(toSummary),
            unmatchedCount: store.countUnmatched(),
            signatureRejections: store.signatureRejections(),
            modelCalls: store.listModelCalls(null),
            outputs: store.listOutputs(null),
        };
    }

    forIncident(incidentId: string): IncidentDiagnostics | null {
        const { store, incidents } = this.deps;
        const incident = incidents.getIncident(incidentId);
        if (!incident) return null;
        const webhooks = store.listWebhooksForIncident(incident.id, incident.botId);
        const latencies = store
            .listDeliveredUtterances(incident.id)
            .map(speechEndToReceivedMs)
            .filter((ms): ms is number => ms !== null);
        return {
            incidentId: incident.id,
            webhooks: webhooks.map(toSummary),
            recallStatusHistory: statusHistory(webhooks),
            modelCalls: store.listModelCalls(incident.id),
            outputs: store.listOutputs(incident.id),
            // The last post-call transcript reconciliation (incidents/reconcile.ts).
            reconciliation: incidents.getReconciliation(incident.id),
            latency: latencyStats(latencies),
            createBotCurl:
                incident.mode === "live"
                    ? buildCreateBotCurl({
                          region: this.deps.region,
                          incidentId: incident.id,
                          botName: this.deps.botName,
                      })
                    : null,
        };
    }

    /**
     * The stored payload. Redacted unless `reveal` is set; an expired payload
     * is reported as expired either way.
     */
    payload(webhookId: string, reveal: boolean): WebhookPayload | null {
        const event = this.deps.store.getWebhook(webhookId);
        if (!event) return null;
        if (event.body === null) {
            return { webhookId, redacted: !reveal, expired: true, body: null };
        }
        const body: unknown = JSON.parse(event.body);
        return reveal
            ? { webhookId, redacted: false, expired: false, body }
            : {
                  webhookId,
                  redacted: true,
                  expired: false,
                  body: redactPayload(body, this.deps.redact),
              };
    }

    trace(webhookId: string): EventTrace | null {
        const event = this.deps.store.getWebhook(webhookId);
        if (!event) return null;
        const inbound = event.body === null ? null : normalizeRecallEvent(JSON.parse(event.body));

        const steps: Step[] = [
            step("Signature verified", true, `/webhooks/recall/${event.route}`),
            ...storedSteps(event),
            normalizedStep(inbound),
        ];
        const incident =
            event.status === "processed" && event.incidentId
                ? this.deps.incidents.getIncident(event.incidentId)
                : null;
        if (incident) steps.push(...this.appliedSteps(event, inbound, incident));

        return { webhookId, event: event.event, receivedAt: event.receivedAt, steps };
    }

    // -----------------------------------------------------------------------

    /** What processing did with the event, from the records it left behind. */
    private appliedSteps(
        event: StoredWebhook,
        inbound: RecallInbound | null,
        incident: Incident,
    ): Step[] {
        const { store } = this.deps;
        switch (inbound?.kind ?? kindFromEventName(event.event)) {
            case "transcript":
                return this.transcriptSteps(event, incident);
            case "chat":
                return [
                    store.chatMessageForSource(event.webhookId)
                        ? step("Stored as a chat message", true, null)
                        : step("Not stored as a chat message", null, "empty or repeated message"),
                ];
            case "participant":
                return [step("Applied to the participant list", true, null)];
            case "bot_status":
                return [
                    step("Applied to the incident", true, event.stateChange ?? "no state change"),
                ];
            case "artifact_status":
            case "ignored":
                return [step("Noted in the activity list", true, null)];
            default:
                return [];
        }
    }

    private transcriptSteps(event: StoredWebhook, incident: Incident): Step[] {
        const { store, incidents } = this.deps;
        const seq = store.utteranceSeqForSource(event.webhookId);
        if (seq === null) {
            return [step("Not added to the transcript", null, "partial or empty transcript")];
        }
        const id = `U${seq}`;
        const utterance = incidents.listUtterances(incident.id, seq - 1)[0];
        const latency = utterance
            ? speechEndToReceivedMs({ ...utterance, receivedAt: event.receivedAt })
            : null;
        const steps = [
            step(
                `Added as ${id}`,
                true,
                latency === null ? null : `speech end → received: ${seconds(latency)}`,
            ),
        ];

        const batches = store.listBatches(incident.id).filter((b) => b.utteranceIds.includes(id));
        for (const batch of batches) {
            const call = batch.modelCallId === null ? null : store.getModelCall(batch.modelCallId);
            steps.push(
                step(
                    batch.kind === "rebuild"
                        ? `Re-analyzed in rebuild batch #${batch.batch}`
                        : `Analyzed in batch #${batch.batch}`,
                    true,
                    [
                        batch.kind,
                        `revision ${batch.analysisRevision}`,
                        call ? `${call.model}, ${seconds(call.durationMs)}` : null,
                    ]
                        .filter(Boolean)
                        .join(", "),
                ),
            );
        }

        const analysis = incidents.getAnalysisStatus(incident.id);
        const analyzed = batches.length > 0 || analysis.cursorSeq >= seq;
        if (batches.length === 0) {
            if (analyzed) {
                steps.push(step("Analyzed", true, "batch not recorded"));
            } else if (incident.analysisMode === "none") {
                steps.push(step("Not analyzed", null, "transcript-only mode: no model configured"));
            } else if (analysis.error) {
                steps.push(
                    step("Waiting for analysis", false, `last attempt failed: ${analysis.error}`),
                );
            } else {
                steps.push(step("Waiting for analysis", null, "runs after the next pause"));
            }
        }
        if (analyzed) steps.push(this.citationStep(incident.id, id));
        return steps;
    }

    private citationStep(incidentId: string, utteranceId: string): Step {
        const { incidents } = this.deps;
        const timeline = incidents
            .listTimeline(incidentId)
            .filter((entry) => entry.evidence.includes(utteranceId))
            .map((entry) => (entry.supersededBy ? `${entry.id} (superseded)` : entry.id));
        const actions = incidents
            .listActions(incidentId)
            .filter((action) => action.evidence.includes(utteranceId))
            .map((action) => action.id);
        const rootCause = incidents
            .getSituation(incidentId)
            ?.rootCause.evidence.includes(utteranceId);

        const parts = [
            timeline.length ? `timeline ${timeline.join(", ")}` : null,
            actions.length ? `action ${actions.join(", ")}` : null,
            rootCause ? "root cause" : null,
        ].filter(Boolean);
        return parts.length
            ? step(`Cited by ${parts.join(", ")}`, true, null)
            : step("Not cited by the record", null, null);
    }
}

// ---------------------------------------------------------------------------
// Trace steps that need only the stored event
// ---------------------------------------------------------------------------

function storedSteps(event: StoredWebhook): Step[] {
    const tries = `${event.attempts} attempt${event.attempts === 1 ? "" : "s"}`;
    switch (event.status) {
        case "pending":
            return [step("Stored", null, "pending, not processed yet")];
        case "processed":
            return event.incidentId
                ? [step("Stored", true, `pending → processed, ${tries}`)]
                : [
                      step("Stored", true, `pending → processed, ${tries}`),
                      step("Not applied", null, "no bot ID in the payload"),
                  ];
        case "unmatched":
            return [
                step("Stored", true, "pending → unmatched"),
                step("Matched to an incident", false, event.lastError),
            ];
        case "failed":
            return [step("Stored", false, `pending → failed after ${tries}: ${event.lastError}`)];
    }
}

function normalizedStep(inbound: RecallInbound | null): Step {
    if (!inbound) {
        return step("Normalized", null, "payload expired; the rest comes from stored records");
    }
    switch (inbound.kind) {
        case "transcript":
            return inbound.final
                ? step(
                      "Normalized",
                      true,
                      `finalized utterance, ${initials(inbound.participant.name)}`,
                  )
                : step("Normalized", true, "partial transcript (never stored)");
        case "participant":
            return step(
                "Normalized",
                true,
                `participant ${inbound.action}, ${initials(inbound.participant.name)}`,
            );
        case "chat": {
            const n = countWords(inbound.text);
            return step(
                "Normalized",
                true,
                `chat message, ${initials(inbound.participant.name)}, ${n} word${n === 1 ? "" : "s"}`,
            );
        }
        case "bot_status":
            return step(
                "Normalized",
                true,
                `bot status ${inbound.code}${inbound.subCode ? ` (${inbound.subCode})` : ""}`,
            );
        case "artifact_status":
            return step("Normalized", true, `${inbound.artifact} status ${inbound.code}`);
        case "ignored":
            return step("Not used by this app", null, inbound.reason);
    }
}

/** Used when the payload has expired and only the event name is left. */
function kindFromEventName(event: string): RecallInbound["kind"] | null {
    if (event === "transcript.data") return "transcript";
    if (event === "participant_events.chat_message") return "chat";
    if (event.startsWith("participant_events.")) return "participant";
    if (event.startsWith("bot.")) return "bot_status";
    if (event.startsWith("recording.") || event.startsWith("transcript.")) return "artifact_status";
    return null;
}

function step(label: string, ok: boolean | null, detail: string | null): Step {
    return { label, ok, detail };
}

function seconds(ms: number): string {
    return `${(ms / 1000).toFixed(1)} s`;
}

function toSummary(event: StoredWebhook): WebhookEventSummary {
    return {
        webhookId: event.webhookId,
        arrival: event.arrival,
        route: event.route,
        event: event.event,
        botId: event.botId,
        incidentId: event.incidentId,
        status: event.status,
        attempts: event.attempts,
        lastError: event.lastError,
        receivedAt: event.receivedAt,
        processedAt: event.processedAt,
        payloadExpired: event.payloadExpired,
    };
}

/** Bot status webhooks in Recall's order. An expired payload still shows its code, from the event name. */
function statusHistory(webhooks: StoredWebhook[]): IncidentDiagnostics["recallStatusHistory"] {
    return webhooks
        .filter((event) => event.event.startsWith("bot."))
        .map((event) => {
            const inbound =
                event.body === null ? null : normalizeRecallEvent(JSON.parse(event.body));
            return inbound?.kind === "bot_status"
                ? { code: inbound.code, subCode: inbound.subCode, at: inbound.updatedAt }
                : { code: event.event.slice("bot.".length), subCode: null, at: event.receivedAt };
        })
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

// ---------------------------------------------------------------------------
// Latency: from the end of speech to the webhook arriving here
// ---------------------------------------------------------------------------

/**
 * Recall gives the first word's wall-clock start and every word's offset from
 * the start of the recording, so the end of speech is the start plus the
 * spoken duration. null when the offsets are missing.
 */
export function speechEndToReceivedMs(
    u: Pick<DeliveredUtterance, "startedAt" | "startOffsetSec" | "endOffsetSec" | "receivedAt">,
): number | null {
    if (u.startOffsetSec === null || u.endOffsetSec === null) return null;
    const speechEnd = Date.parse(u.startedAt) + (u.endOffsetSec - u.startOffsetSec) * 1000;
    const received = Date.parse(u.receivedAt);
    if (!Number.isFinite(speechEnd) || !Number.isFinite(received)) return null;
    return received - speechEnd;
}

/** Nearest-rank percentile. */
export function percentile(values: number[], p: number): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
    return sorted[rank - 1] ?? null;
}

export function latencyStats(values: number[]): IncidentDiagnostics["latency"] {
    return { samples: values.length, p50Ms: percentile(values, 50), p95Ms: percentile(values, 95) };
}
