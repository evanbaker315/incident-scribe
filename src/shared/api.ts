import { z } from "zod";
import {
    ActionItemSchema,
    ActivityItemSchema,
    AnalysisStatusSchema,
    ChatMessageSchema,
    IncidentSchema,
    ParticipantSchema,
    PostmortemSchema,
    SeveritySchema,
    SituationSchema,
    TimelineEntrySchema,
    UtteranceSchema,
} from "./domain";

/**
 * The contract between the local API and the dashboard.
 *
 *   GET    /api/health                       -> Capabilities
 *   GET    /api/incidents                    -> Incident[]  (newest first)
 *   POST   /api/incidents                    -> Incident    (creates it and sends a bot)
 *   POST   /api/replay                       -> Incident    (starts a simulated incident)
 *   GET    /api/incidents/:id                -> IncidentSnapshot
 *   GET    /api/incidents/:id/stream         -> Server-Sent Events of StreamEvent
 *   PATCH  /api/incidents/:id                -> Incident    (settings)
 *   POST   /api/incidents/:id/stop           -> Incident    (bot leaves the call)
 *   POST   /api/incidents/:id/catchup        -> ChatMessage (send a catch-up now)
 *   POST   /api/incidents/:id/postmortem     -> Postmortem  (regenerate)
 *   DELETE /api/incidents/:id                -> 204         (delete local data)
 *
 * Errors use ApiError with a non-2xx status.
 *
 * This API listens on localhost only. It has no authentication, which is why
 * it is never the port exposed through a tunnel.
 */

export const CreateIncidentRequestSchema = z.object({
    title: z.string().trim().min(1).max(200),
    meetingUrl: z.string().trim().url(),
    service: z.string().trim().max(100).nullish(),
    severity: SeveritySchema.nullish(),
    autoCatchup: z.boolean().default(true),
    /** Ask Recall not to retain recording media for this call (retention: null). */
    zeroDataRetention: z.boolean().default(false),
    /** Opt in to posting updates for this incident. Both default to off. */
    postToSlack: z.boolean().default(false),
    postToDiscord: z.boolean().default(false),
});
export type CreateIncidentRequest = z.input<typeof CreateIncidentRequestSchema>;

export const StartReplayRequestSchema = z.object({
    /** How much faster than real time the simulation is paced on screen. */
    speed: z.number().positive().max(100).default(3),
});
export type StartReplayRequest = z.input<typeof StartReplayRequestSchema>;

export const UpdateIncidentRequestSchema = z.object({
    autoCatchup: z.boolean().optional(),
});
export type UpdateIncidentRequest = z.infer<typeof UpdateIncidentRequestSchema>;

/** What this server instance can do, so the dashboard can explain what is disabled and why. */
export const CapabilitiesSchema = z.object({
    live: z.object({
        enabled: z.boolean(),
        /** Names of missing settings when live mode is disabled. Never values. */
        reason: z.string().nullable(),
        region: z.string().nullable(),
    }),
    /** Configured external targets. Labels are display names, never the webhook URLs. */
    outputs: z
        .object({
            slack: z.object({ configured: z.boolean(), label: z.string().nullable() }),
            discord: z.object({ configured: z.boolean(), label: z.string().nullable() }),
            /** REPLAY_SEND_OUTPUTS=1 and a target is configured: the simulation will post. */
            replaySendsOutputs: z.boolean().optional(),
        })
        .optional(),
    llm: z.object({
        mode: z.enum(["anthropic", "none"]),
        model: z.string().nullable(),
        /** Why the model is unavailable, when it is. */
        reason: z.string().nullable(),
    }),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

/** Everything the incident workspace needs to render. Also the recovery path after an SSE reconnect. */
export const IncidentSnapshotSchema = z.object({
    incident: IncidentSchema,
    participants: z.array(ParticipantSchema),
    utterances: z.array(UtteranceSchema),
    timeline: z.array(TimelineEntrySchema),
    actions: z.array(ActionItemSchema),
    situation: SituationSchema.nullable(),
    chat: z.array(ChatMessageSchema),
    /** The latest revision, if any. */
    postmortem: PostmortemSchema.nullable(),
    activity: z.array(ActivityItemSchema),
    analysis: AnalysisStatusSchema,
    /**
     * The last post-call transcript reconciliation, if one ran. Optional so
     * older clients and fixtures keep working. (Lazy: the schema is defined
     * further down with the diagnostics types.)
     */
    reconciliation: z.lazy(() => ReconciliationSummarySchema.nullable()).optional(),
});
export type IncidentSnapshot = z.infer<typeof IncidentSnapshotSchema>;

// ---------------------------------------------------------------------------
// Live captions
// ---------------------------------------------------------------------------

export const CaptionSchema = z.object({
    /** Participant plus the utterance's first-word start (or first-partial arrival). */
    key: z.string(),
    participantId: z.string(),
    speaker: z.string(),
    text: z.string(),
    startOffsetSec: z.number().nullable(),
    at: z.string(),
});
export type Caption = z.infer<typeof CaptionSchema>;

// ---------------------------------------------------------------------------
// Postmortem editing
//
//   PUT /api/incidents/:id/postmortem   EditPostmortemRequest -> Postmortem (409 if basedOnRevision is stale)
//   GET /api/incidents/:id/postmortems  -> Postmortem[] (all revisions, oldest first)
// ---------------------------------------------------------------------------

export const EditPostmortemRequestSchema = z.object({
    markdown: z.string().min(1).max(200_000),
    basedOnRevision: z.number().int().positive(),
});
export type EditPostmortemRequest = z.infer<typeof EditPostmortemRequestSchema>;

// ---------------------------------------------------------------------------
// Diagnostics (local developer tool; payloads are redacted unless revealed)
//
//   GET /api/diagnostics                         -> GlobalDiagnostics
//   GET /api/incidents/:id/diagnostics           -> IncidentDiagnostics
//   GET /api/webhook-events/:webhookId/trace     -> EventTrace
//   GET /api/webhook-events/:webhookId/payload   -> WebhookPayload (redacted; ?reveal=1 for raw)
// ---------------------------------------------------------------------------

export const WebhookEventSummarySchema = z.object({
    webhookId: z.string(),
    arrival: z.number().int(),
    route: z.enum(["realtime", "status"]),
    event: z.string(),
    botId: z.string().nullable(),
    incidentId: z.string().nullable(),
    status: z.enum(["pending", "processed", "unmatched", "failed"]),
    attempts: z.number().int(),
    lastError: z.string().nullable(),
    receivedAt: z.string(),
    processedAt: z.string().nullable(),
    payloadExpired: z.boolean(),
});
export type WebhookEventSummary = z.infer<typeof WebhookEventSummarySchema>;

export const EventTraceStepSchema = z.object({
    label: z.string(),
    /** true done, false failed, null not applicable or not reached. */
    ok: z.boolean().nullable(),
    detail: z.string().nullable(),
});

export const EventTraceSchema = z.object({
    webhookId: z.string(),
    event: z.string(),
    receivedAt: z.string(),
    steps: z.array(EventTraceStepSchema),
});
export type EventTrace = z.infer<typeof EventTraceSchema>;

export const WebhookPayloadSchema = z.object({
    webhookId: z.string(),
    redacted: z.boolean(),
    expired: z.boolean(),
    body: z.unknown(),
});
export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>;

export const ModelCallSummarySchema = z.object({
    id: z.number().int(),
    incidentId: z.string().nullable(),
    purpose: z.enum(["analyze", "narrative", "answer", "check"]),
    model: z.string(),
    startedAt: z.string(),
    durationMs: z.number(),
    inputTokens: z.number().int().nullable(),
    outputTokens: z.number().int().nullable(),
    outcome: z.enum(["ok", "error", "refusal"]),
    errorClass: z.string().nullable(),
});
export type ModelCallSummary = z.infer<typeof ModelCallSummarySchema>;

// External outputs (Slack, Discord). Best-effort delivery, never exactly-once.
//
//   GET  /api/incidents/:id/outputs                 -> OutputDeliverySummary[]
//   POST /api/incidents/:id/outputs/postmortem      -> OutputDeliverySummary[] ("Post postmortem again")
//   POST /api/output-deliveries/:deliveryId/resend  -> OutputDeliverySummary   ("Send again"; failed or ambiguous only)
export const OutputDeliverySummarySchema = z.object({
    id: z.number().int(),
    incidentId: z.string(),
    target: z.enum(["slack", "discord"]),
    event: z.string(),
    deliveryKey: z.string(),
    /** "ambiguous": the request was sent but no response came back, so it may or may not have arrived. */
    status: z.enum(["pending", "delivered", "failed", "ambiguous"]),
    attempts: z.number().int(),
    lastError: z.string().nullable(),
    createdAt: z.string(),
});
export type OutputDeliverySummary = z.infer<typeof OutputDeliverySummarySchema>;

export const ReconciliationSummarySchema = z.object({
    status: z.enum(["not_run", "running", "done", "skipped", "failed"]),
    capturedLive: z.number().int(),
    /**
     * Recall's stored transcript as speech runs: one speaker's consecutive
     * words, split at pauses of 1.5 s or more. Comparable to capturedLive
     * (utterances); Recall's own segments merge a speaker's turns.
     */
    storedTranscript: z.number().int().nullable(),
    /** Words in Recall's stored transcript. Optional for summaries saved before it existed. */
    storedWords: z.number().int().nullable().optional(),
    recovered: z.number().int(),
    possibleDuplicates: z.number().int(),
    rebuilt: z.boolean(),
    reason: z.string().nullable(),
    finishedAt: z.string().nullable(),
    /** Recall's transcript ID, saved so a restart can resume a running job. */
    transcriptId: z.string().nullable().optional(),
});
export type ReconciliationSummary = z.infer<typeof ReconciliationSummarySchema>;

export const IncidentDiagnosticsSchema = z.object({
    incidentId: z.string(),
    webhooks: z.array(WebhookEventSummarySchema),
    recallStatusHistory: z.array(
        z.object({ code: z.string(), subCode: z.string().nullable(), at: z.string() }),
    ),
    modelCalls: z.array(ModelCallSummarySchema),
    outputs: z.array(OutputDeliverySummarySchema),
    reconciliation: ReconciliationSummarySchema.nullable(),
    /** Speech end to webhook received, over finalized utterances. */
    latency: z.object({
        samples: z.number().int(),
        p50Ms: z.number().nullable(),
        p95Ms: z.number().nullable(),
    }),
    /** The Create Bot request this incident sent, with placeholders for secrets and meeting details. */
    createBotCurl: z.string().nullable(),
});
export type IncidentDiagnostics = z.infer<typeof IncidentDiagnosticsSchema>;

export const GlobalDiagnosticsSchema = z.object({
    webhooks: z.array(WebhookEventSummarySchema),
    unmatchedCount: z.number().int(),
    signatureRejections: z.object({ realtime: z.number().int(), status: z.number().int() }),
    modelCalls: z.array(ModelCallSummarySchema),
    outputs: z.array(OutputDeliverySummarySchema),
});
export type GlobalDiagnostics = z.infer<typeof GlobalDiagnosticsSchema>;

/**
 * Live updates. Each event carries the full new value of what changed, so the
 * dashboard merges by ID and never has to apply a diff. If the stream drops,
 * the dashboard refetches the snapshot instead of trying to replay events.
 */
export const StreamEventSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("incident"), incident: IncidentSchema }),
    z.object({ type: z.literal("utterance"), utterance: UtteranceSchema }),
    z.object({ type: z.literal("participants"), participants: z.array(ParticipantSchema) }),
    z.object({ type: z.literal("timeline"), entries: z.array(TimelineEntrySchema) }),
    z.object({ type: z.literal("actions"), actions: z.array(ActionItemSchema) }),
    z.object({ type: z.literal("situation"), situation: SituationSchema }),
    z.object({ type: z.literal("chat"), message: ChatMessageSchema }),
    z.object({ type: z.literal("postmortem"), postmortem: PostmortemSchema }),
    z.object({ type: z.literal("activity"), item: ActivityItemSchema }),
    z.object({ type: z.literal("analysis"), analysis: AnalysisStatusSchema }),
    /** An in-progress (partial) transcript line. Never stored; replaced by the final utterance. */
    z.object({ type: z.literal("caption"), caption: CaptionSchema }),
    z.object({ type: z.literal("caption_clear"), key: z.string() }),
    /** Post-call transcript reconciliation progress or result. */
    z.object({ type: z.literal("reconciliation"), reconciliation: ReconciliationSummarySchema }),
]);
export type StreamEvent = z.infer<typeof StreamEventSchema>;

export const ApiErrorSchema = z.object({
    error: z.object({
        code: z.string(),
        message: z.string(),
    }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
