import {
    ArtifactStatusEventSchema,
    BotStatusEventSchema,
    ParticipantEventSchema,
    type RecallParticipant,
    type StoredTranscript,
    TranscriptEventSchema,
} from "./schemas";

/**
 * Translates verified Recall payloads into the app's own event types.
 *
 * Together with schemas.ts, this is where Recall's webhook payloads are read
 * (client.ts handles the REST API's responses). Everything downstream
 * (ingest, analysis, replay) works with RecallInbound, so a change in a
 * Recall webhook payload is a change in this file and schemas.ts only.
 */

export interface ParticipantRef {
    /** Recall's participant ID as a string. On Meet, a rejoin may keep it or get a new one. */
    id: string;
    /**
     * Google Meet's static participant ID when the person is signed in; it
     * survives rejoins. null for anonymous guests.
     */
    stableId: string | null;
    name: string;
    isHost: boolean;
}

export type RecallInbound =
    | {
          kind: "transcript";
          botId: string;
          /** Finalized utterance (transcript.data) or in-progress text (transcript.partial_data). */
          final: boolean;
          participant: ParticipantRef;
          text: string;
          /** Wall-clock start of the first word, if Recall provided it. */
          startedAt: string | null;
          startOffsetSec: number | null;
          endOffsetSec: number | null;
      }
    | {
          kind: "participant";
          botId: string;
          action: "join" | "leave" | "update";
          participant: ParticipantRef;
          at: string | null;
          offsetSec: number;
      }
    | {
          kind: "chat";
          botId: string;
          participant: ParticipantRef;
          text: string;
          to: string | null;
          at: string | null;
      }
    | {
          kind: "bot_status";
          botId: string;
          /** e.g. joining_call, in_waiting_room, in_call_recording, call_ended, done, fatal. Open set. */
          code: string;
          subCode: string | null;
          updatedAt: string;
          metadata: Record<string, unknown>;
      }
    | {
          kind: "artifact_status";
          botId: string | null;
          artifact: "recording" | "transcript";
          code: string;
          subCode: string | null;
          updatedAt: string;
          /** Kept so transcript.done can be followed by Retrieve Transcript. */
          transcriptId: string | null;
          recordingId: string | null;
      }
    | {
          /** A valid Recall event this app does not use, or one it could not parse. */
          kind: "ignored";
          event: string;
          botId: string | null;
          reason: string;
      };

export type RecallInboundKind = RecallInbound["kind"];

/** Normalize one verified webhook body. Never throws: unparseable input becomes "ignored". */
export function normalizeRecallEvent(body: unknown): RecallInbound {
    const event = eventName(body);

    if (event === "transcript.data" || event === "transcript.partial_data") {
        const parsed = TranscriptEventSchema.safeParse(body);
        if (!parsed.success) return ignored(body, "transcript payload did not match the schema");
        const { words, participant } = parsed.data.data.data;
        const first = words[0];
        const last = words.at(-1);
        return {
            kind: "transcript",
            botId: parsed.data.data.bot?.id ?? "",
            final: event === "transcript.data",
            participant: toRef(participant),
            text: words
                .map((word) => word.text)
                .join(" ")
                .trim(),
            startedAt: first?.start_timestamp?.absolute ?? null,
            startOffsetSec: first?.start_timestamp?.relative ?? null,
            endOffsetSec: last?.end_timestamp?.relative ?? null,
        };
    }

    if (event.startsWith("participant_events.")) {
        const parsed = ParticipantEventSchema.safeParse(body);
        if (!parsed.success) return ignored(body, `${event} is not handled`);
        const inner = parsed.data.data.data;
        const botId = parsed.data.data.bot?.id ?? "";
        const participant = toRef(inner.participant);
        if (parsed.data.event === "participant_events.chat_message") {
            return {
                kind: "chat",
                botId,
                participant,
                text: inner.data?.text ?? "",
                to: inner.data?.to ?? null,
                at: inner.timestamp.absolute ?? null,
            };
        }
        return {
            kind: "participant",
            botId,
            action: parsed.data.event.slice("participant_events.".length) as
                "join" | "leave" | "update",
            participant,
            at: inner.timestamp.absolute ?? null,
            offsetSec: inner.timestamp.relative,
        };
    }

    if (event.startsWith("bot.")) {
        const parsed = BotStatusEventSchema.safeParse(body);
        if (!parsed.success) return ignored(body, "bot status payload did not match the schema");
        const { bot, data } = parsed.data.data;
        return {
            kind: "bot_status",
            botId: bot.id,
            code: data.code,
            subCode: data.sub_code ?? null,
            updatedAt: data.updated_at,
            metadata: bot.metadata ?? {},
        };
    }

    if (event.startsWith("recording.") || event.startsWith("transcript.")) {
        const parsed = ArtifactStatusEventSchema.safeParse(body);
        if (!parsed.success)
            return ignored(body, "artifact status payload did not match the schema");
        const { bot, data, transcript, recording } = parsed.data.data;
        return {
            kind: "artifact_status",
            botId: bot?.id ?? null,
            artifact: event.startsWith("recording.") ? "recording" : "transcript",
            code: data.code,
            subCode: data.sub_code ?? null,
            updatedAt: data.updated_at,
            transcriptId: transcript?.id ?? null,
            recordingId: recording?.id ?? null,
        };
    }

    return ignored(body, "event type is not used by this app");
}

/**
 * One segment of Recall's stored transcript, in the app's terms. Recall
 * merges a speaker's consecutive turns into one segment, even across long
 * pauses (seen on a live Google Meet call: five live utterances over two
 * minutes came back as a single 51-word segment), so reconciliation works
 * on the words, not the segments.
 */
export interface StoredSegment {
    participant: ParticipantRef;
    words: StoredWord[];
}

export interface StoredWord {
    text: string;
    /** Wall clock; null for some transcripts. */
    startedAt: string | null;
    /** Seconds since recording started: the same clock as live transcript offsets. */
    startOffsetSec: number | null;
    endOffsetSec: number | null;
}

/** Translates the downloaded transcript JSON. Empty words and segments are dropped. */
export function normalizeStoredTranscript(transcript: StoredTranscript): StoredSegment[] {
    const segments: StoredSegment[] = [];
    for (const segment of transcript) {
        const words = segment.words
            .map((word) => ({
                text: word.text.trim(),
                startedAt: word.start_timestamp?.absolute ?? null,
                startOffsetSec: word.start_timestamp?.relative ?? null,
                endOffsetSec: word.end_timestamp?.relative ?? null,
            }))
            .filter((word) => word.text !== "");
        if (words.length > 0) segments.push({ participant: toRef(segment.participant), words });
    }
    return segments;
}

/** The incident ID this app stored in the bot's metadata at creation, if present. */
export function incidentIdFromMetadata(metadata: Record<string, unknown>): string | null {
    const value = metadata.incident_id;
    return typeof value === "string" ? value : null;
}

function toRef(participant: RecallParticipant): ParticipantRef {
    return {
        id: participant.id === null ? "unknown" : String(participant.id),
        stableId: participant.extra_data?.google_meet?.static_participant_id ?? null,
        name: participant.name?.trim() || "Unknown speaker",
        isHost: participant.is_host ?? false,
    };
}

function eventName(body: unknown): string {
    const event = (body as { event?: unknown } | null)?.event;
    return typeof event === "string" ? event : "";
}

function ignored(body: unknown, reason: string): RecallInbound {
    const data = (body as { data?: { bot?: { id?: unknown } } } | null)?.data;
    const botId = typeof data?.bot?.id === "string" ? data.bot.id : null;
    return { kind: "ignored", event: eventName(body) || "unknown", botId, reason };
}
