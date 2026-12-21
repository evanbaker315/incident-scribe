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
});
export type IncidentSnapshot = z.infer<typeof IncidentSnapshotSchema>;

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
]);
export type StreamEvent = z.infer<typeof StreamEventSchema>;

export const ApiErrorSchema = z.object({
    error: z.object({
        code: z.string(),
        message: z.string(),
    }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
