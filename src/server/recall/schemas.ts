import { z } from "zod";

/**
 * Zod schemas for the Recall.ai webhook payloads this app consumes.
 *
 * These were written from real Google Meet payloads (API v1.11) and the docs:
 *   https://docs.recall.ai/docs/real-time-event-payloads
 *   https://docs.recall.ai/docs/bot-status-change-events
 *
 * They are deliberately loose: fields the app does not use are not listed,
 * unknown fields are allowed, and status codes are plain strings because
 * Recall may add new codes without notice.
 */

const ResourceRefSchema = z.object({
    id: z.string(),
    metadata: z.record(z.string(), z.unknown()).nullish(),
});

const TimestampSchema = z.object({
    /** Seconds since the recording started. */
    relative: z.number(),
    /** ISO 8601 wall-clock time. */
    absolute: z.string().nullish(),
});

export const RecallParticipantSchema = z.object({
    /** Platform participant ID. On Google Meet a rejoin may keep it or get a new one. */
    id: z.number().nullable(),
    name: z.string().nullable(),
    is_host: z.boolean().nullish(),
    platform: z.string().nullish(),
    extra_data: z
        .object({
            google_meet: z
                .object({
                    // Present for signed-in Google users and stable across rejoins.
                    // null for anonymous guests, including other bots.
                    static_participant_id: z.string().nullish(),
                })
                .nullish(),
        })
        .passthrough()
        .nullish(),
});
export type RecallParticipant = z.infer<typeof RecallParticipantSchema>;

/** Fields every real-time event carries alongside its data. */
const RealtimeEnvelopeSchema = z.object({
    bot: ResourceRefSchema.nullish(),
    recording: ResourceRefSchema.nullish(),
});

const WordSchema = z.object({
    text: z.string(),
    start_timestamp: TimestampSchema.nullish(),
    end_timestamp: TimestampSchema.nullish(),
});

/** transcript.data (finalized) and transcript.partial_data (in progress) share a shape. */
export const TranscriptEventSchema = z.object({
    event: z.enum(["transcript.data", "transcript.partial_data"]),
    data: RealtimeEnvelopeSchema.extend({
        data: z.object({
            words: z.array(WordSchema),
            participant: RecallParticipantSchema,
        }),
    }),
});
export type TranscriptEvent = z.infer<typeof TranscriptEventSchema>;

export const ParticipantEventSchema = z.object({
    event: z.enum([
        "participant_events.join",
        "participant_events.leave",
        "participant_events.update",
        "participant_events.chat_message",
    ]),
    data: RealtimeEnvelopeSchema.extend({
        data: z.object({
            participant: RecallParticipantSchema,
            timestamp: TimestampSchema,
            // For chat_message: { text, to }. null for join and leave.
            data: z
                .object({
                    text: z.string().optional(),
                    to: z.string().nullish(),
                })
                .passthrough()
                .nullish(),
        }),
    }),
});
export type ParticipantEvent = z.infer<typeof ParticipantEventSchema>;

const StatusSchema = z.object({
    code: z.string(),
    sub_code: z.string().nullish(),
    updated_at: z.string(),
});

/** bot.* status webhooks delivered to the dashboard-configured endpoint. */
export const BotStatusEventSchema = z.object({
    event: z.string().startsWith("bot."),
    data: z.object({
        bot: ResourceRefSchema,
        data: StatusSchema,
    }),
});
export type BotStatusEvent = z.infer<typeof BotStatusEventSchema>;

/** recording.* and transcript.* artifact status webhooks. */
export const ArtifactStatusEventSchema = z.object({
    event: z.string().regex(/^(recording|transcript)\./),
    data: z.object({
        bot: ResourceRefSchema.nullish(),
        recording: ResourceRefSchema.nullish(),
        transcript: ResourceRefSchema.nullish(),
        data: StatusSchema,
    }),
});
export type ArtifactStatusEvent = z.infer<typeof ArtifactStatusEventSchema>;

// ---------------------------------------------------------------------------
// Stored transcript (fetched after the call for reconciliation)
// ---------------------------------------------------------------------------

/**
 * Retrieve Transcript: GET /api/v1/transcript/{id}/. Only the download URL is
 * used. https://docs.recall.ai/reference/transcript_retrieve
 */
export const TranscriptArtifactSchema = z.object({
    id: z.string(),
    data: z.object({ download_url: z.string().nullish() }).passthrough(),
});

/**
 * The JSON behind data.download_url: one entry per segment, each with its
 * participant and words. absolute timestamps can be null (they are for async
 * transcripts); relative is seconds since recording started.
 * https://docs.recall.ai/docs/download-schemas#json-transcript-download-url
 */
export const StoredTranscriptSchema = z.array(
    z.object({
        participant: RecallParticipantSchema,
        words: z.array(WordSchema),
    }),
);
export type StoredTranscript = z.infer<typeof StoredTranscriptSchema>;
