import { z } from "zod";

/**
 * Domain model shared by the server and the dashboard.
 *
 * These are this app's own types. Recall.ai payloads are validated and
 * translated into them in src/server/recall, so nothing outside that folder
 * depends on Recall's wire format.
 *
 * All timestamps are ISO 8601 strings.
 */

export const IncidentModeSchema = z.enum(["live", "replay"]);
export type IncidentMode = z.infer<typeof IncidentModeSchema>;

/**
 * Where an incident is in its capture lifecycle. For live incidents the middle
 * states follow Recall's bot status events; replay walks the same states from
 * recorded fixtures.
 *
 *   created      incident exists, nothing requested yet
 *   requesting   Create Bot is in flight (including waits for bot capacity)
 *   joining      Recall accepted the request and the bot is connecting
 *   waiting_room the bot is waiting for a host to admit it
 *   in_call      the bot is in the meeting but not recording yet
 *   recording    transcript and participant events are flowing
 *   ending       the call ended; remaining events and analysis are draining
 *   finalizing   the postmortem is being written
 *   completed    terminal
 *   failed       terminal; stateDetail says why
 *
 * A meeting ending is not the incident being resolved. These states describe
 * capture only.
 */
export const IncidentStateSchema = z.enum([
    "created",
    "requesting",
    "joining",
    "waiting_room",
    "in_call",
    "recording",
    "ending",
    "finalizing",
    "completed",
    "failed",
]);
export type IncidentState = z.infer<typeof IncidentStateSchema>;

export const TERMINAL_STATES: readonly IncidentState[] = ["completed", "failed"];

export const SeveritySchema = z.enum(["SEV1", "SEV2", "SEV3", "SEV4"]);
export type Severity = z.infer<typeof SeveritySchema>;

/**
 * Which model backs incident analysis for this incident.
 *   anthropic  the real provider
 *   mock       the deterministic mock used by replay
 *   none       transcript-only: no working model key, so analysis is disabled
 */
export const AnalysisModeSchema = z.enum(["anthropic", "mock", "none"]);
export type AnalysisMode = z.infer<typeof AnalysisModeSchema>;

export const IncidentSchema = z.object({
    id: z.string(),
    title: z.string(),
    service: z.string().nullable(),
    severity: SeveritySchema.nullable(),
    meetingUrl: z.string().nullable(),
    mode: IncidentModeSchema,
    state: IncidentStateSchema,
    /** Human-readable context for the current state, e.g. why a bot failed. */
    stateDetail: z.string().nullable(),
    botId: z.string().nullable(),
    /** Whether late joiners are briefed automatically. */
    autoCatchup: z.boolean(),
    analysisMode: AnalysisModeSchema,
    /**
     * Recall-side retention for this call. "none" is zero data retention:
     * Recall stores no recording media. Missing means "timed_24h" (incidents
     * created before this field existed).
     */
    retention: z.enum(["timed_24h", "none"]).optional(),
    /** Per-incident opt-in for external updates. Missing means both off. */
    outputs: z.object({ slack: z.boolean(), discord: z.boolean() }).optional(),
    createdAt: z.string(),
    recordingStartedAt: z.string().nullable(),
    endedAt: z.string().nullable(),
});
export type Incident = z.infer<typeof IncidentSchema>;

/**
 * One finalized transcript segment. Utterance IDs ("U12") are unique within an
 * incident and are what every generated claim cites as evidence.
 */
export const UtteranceSchema = z.object({
    id: z.string(),
    incidentId: z.string(),
    seq: z.number().int(),
    participantId: z.string().nullable(),
    speaker: z.string(),
    text: z.string(),
    startedAt: z.string(),
    startOffsetSec: z.number().nullable(),
    endOffsetSec: z.number().nullable(),
    /**
     * "live" arrived as a real-time webhook. "recovered" was filled in after
     * the call from Recall's stored transcript. Missing means "live".
     */
    source: z.enum(["live", "recovered"]).optional(),
});
export type Utterance = z.infer<typeof UtteranceSchema>;

export const ParticipantSchema = z.object({
    /** The meeting platform's participant ID. It changes if someone rejoins. */
    id: z.string(),
    /**
     * Google Meet's static participant ID for a signed-in user, which stays
     * the same across rejoins. null for guests; missing in older records.
     */
    stableId: z.string().nullable().optional(),
    incidentId: z.string(),
    name: z.string(),
    isHost: z.boolean(),
    isBot: z.boolean(),
    joinedAt: z.string(),
    leftAt: z.string().nullable(),
});
export type Participant = z.infer<typeof ParticipantSchema>;

export const TimelineKindSchema = z.enum([
    "observation",
    "hypothesis",
    "decision",
    "mitigation_attempt",
    "mitigation_result",
]);
export type TimelineKind = z.infer<typeof TimelineKindSchema>;

/** Only hypotheses carry a status. A hypothesis stays open until the call says otherwise. */
export const HypothesisStatusSchema = z.enum(["open", "confirmed", "ruled_out"]);
export type HypothesisStatus = z.infer<typeof HypothesisStatusSchema>;

export const TimelineEntrySchema = z.object({
    /** "T3": unique within an incident. */
    id: z.string(),
    incidentId: z.string(),
    kind: TimelineKindSchema,
    summary: z.string(),
    hypothesisStatus: HypothesisStatusSchema.nullable(),
    speaker: z.string().nullable(),
    /** When it was said, taken from the earliest cited utterance. */
    occurredAt: z.string(),
    /** Utterance IDs that support this entry. Never empty. */
    evidence: z.array(z.string()),
    /** Verbatim words from a cited utterance, required for consequential claims. */
    quote: z.string().nullable(),
    /** Set when a later entry replaced this one. Superseded entries are kept as history. */
    supersededBy: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type TimelineEntry = z.infer<typeof TimelineEntrySchema>;

export const ActionStatusSchema = z.enum(["open", "in_progress", "done"]);
export type ActionStatus = z.infer<typeof ActionStatusSchema>;

export const ActionItemSchema = z.object({
    /** "A2": unique within an incident. */
    id: z.string(),
    incidentId: z.string(),
    description: z.string(),
    /** null means nobody was explicitly assigned. Unknown is a legitimate value. */
    owner: z.string().nullable(),
    status: ActionStatusSchema,
    evidence: z.array(z.string()),
    quote: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type ActionItem = z.infer<typeof ActionItemSchema>;

export const RootCauseStatusSchema = z.enum(["unknown", "suspected", "confirmed"]);
export type RootCauseStatus = z.infer<typeof RootCauseStatusSchema>;

export const RootCauseSchema = z.object({
    status: RootCauseStatusSchema,
    statement: z.string().nullable(),
    evidence: z.array(z.string()),
    quote: z.string().nullable(),
});
export type RootCause = z.infer<typeof RootCauseSchema>;

/** The current-state briefing. Catch-up messages are rendered from this. */
export const SituationSchema = z.object({
    incidentId: z.string(),
    /** Two or three sentences a late joiner could read to get oriented. */
    briefing: z.string(),
    impact: z.string().nullable(),
    mitigationStatus: z.string().nullable(),
    openQuestions: z.array(z.string()),
    rootCause: RootCauseSchema,
    updatedAt: z.string(),
});
export type Situation = z.infer<typeof SituationSchema>;

export const ChatMessageSchema = z.object({
    id: z.string(),
    incidentId: z.string(),
    direction: z.enum(["inbound", "outbound"]),
    /**
     *   notice       the capture notice the bot posts when it joins
     *   catchup      a late-joiner briefing
     *   answer       a reply to an in-meeting question
     *   participant  a message a human typed in the meeting chat
     */
    kind: z.enum(["notice", "catchup", "answer", "participant"]),
    sender: z.string().nullable(),
    /** Who the message was addressed to, for display. */
    recipients: z.string().nullable(),
    text: z.string(),
    /**
     *   received   inbound message
     *   accepted   Recall accepted the send request; this is not proof of delivery
     *   seen       the message was observed in the meeting chat
     *   failed     the send request failed; see error
     *   simulated  replay mode: nothing was sent anywhere
     */
    status: z.enum(["received", "accepted", "seen", "failed", "simulated"]),
    error: z.string().nullable(),
    createdAt: z.string(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

/**
 * A postmortem draft. Reports are revisions: a later revision replaces an
 * earlier one when more transcript or analysis became available.
 */
export const PostmortemSchema = z.object({
    incidentId: z.string(),
    revision: z.number().int(),
    markdown: z.string(),
    /** The last utterance seq this revision took into account. */
    coversThroughSeq: z.number().int(),
    /** The analysis revision this report was built from. */
    analysisRevision: z.number().int(),
    /** False when the report was written before capture or analysis finished. */
    complete: z.boolean(),
    incompleteReason: z.string().nullable(),
    /** True once newer transcript or analysis exists than this revision used. */
    stale: z.boolean(),
    model: z.string(),
    generatedAt: z.string(),
    /** "generated" by the model, or "edited" by a person. Missing means "generated". */
    source: z.enum(["generated", "edited"]).optional(),
    /** For an edited revision, the revision the person started from. */
    basedOnRevision: z.number().int().nullable().optional(),
    editedAt: z.string().nullable().optional(),
});
export type Postmortem = z.infer<typeof PostmortemSchema>;

/** A notable event shown in the dashboard's activity list. */
export const ActivityItemSchema = z.object({
    id: z.number().int(),
    incidentId: z.string().nullable(),
    level: z.enum(["info", "warn", "error"]),
    source: z.enum(["recall", "llm", "chat", "system"]),
    message: z.string(),
    createdAt: z.string(),
});
export type ActivityItem = z.infer<typeof ActivityItemSchema>;

/** How far incident analysis has progressed through the transcript. */
export const AnalysisStatusSchema = z.object({
    /** seq of the last utterance that has been analyzed. */
    cursorSeq: z.number().int(),
    /** seq of the last utterance received. */
    lastSeq: z.number().int(),
    /** Incremented every time analysis changes incident state. */
    revision: z.number().int(),
    /** The most recent analysis error, cleared on the next success. */
    error: z.string().nullable(),
});
export type AnalysisStatus = z.infer<typeof AnalysisStatusSchema>;
