import { describe, expect, it } from "vitest";
import {
    incidentIdFromMetadata,
    normalizeRecallEvent,
    normalizeStoredTranscript,
} from "./normalize";
import { StoredTranscriptSchema } from "./schemas";

// Synthetic payloads shaped like real Google Meet webhooks (API v1.11).
const bot = { id: "bot-1", metadata: { incident_id: "inc-1" } };
const recording = { id: "rec-1", metadata: {} };
const signedIn = {
    id: 100,
    name: "Jordan Lee",
    is_host: true,
    platform: "desktop",
    extra_data: { google_meet: { static_participant_id: "static-abc" } },
};
const guest = {
    id: 200,
    name: "Alex Kim",
    is_host: false,
    platform: "mobile_app",
    extra_data: { google_meet: { static_participant_id: null } },
};

function word(text: string, rel: number) {
    return {
        text,
        start_timestamp: {
            relative: rel,
            absolute: new Date(1_766_340_000_000 + rel * 1000).toISOString(),
        },
        end_timestamp: { relative: rel + 0.3, absolute: null },
    };
}

describe("normalizeRecallEvent", () => {
    it("turns transcript.data into a finalized utterance", () => {
        const result = normalizeRecallEvent({
            event: "transcript.data",
            data: {
                bot,
                recording,
                data: {
                    words: [
                        word("error", 10),
                        word("rate", 10.4),
                        word("is", 10.8),
                        word("up", 11),
                    ],
                    participant: signedIn,
                },
            },
        });

        expect(result).toMatchObject({
            kind: "transcript",
            botId: "bot-1",
            final: true,
            text: "error rate is up",
            startOffsetSec: 10,
            endOffsetSec: 11.3,
            participant: { id: "100", stableId: "static-abc", name: "Jordan Lee", isHost: true },
        });
    });

    it("marks transcript.partial_data as not final", () => {
        const result = normalizeRecallEvent({
            event: "transcript.partial_data",
            data: { bot, recording, data: { words: [word("err", 10)], participant: signedIn } },
        });
        expect(result).toMatchObject({ kind: "transcript", final: false, text: "err" });
    });

    it("turns a participant join into a participant event with no stable ID for guests", () => {
        const result = normalizeRecallEvent({
            event: "participant_events.join",
            data: {
                bot,
                recording,
                data: {
                    action: "join",
                    participant: guest,
                    timestamp: { relative: 42.5, absolute: "2026-12-21T19:38:34.000Z" },
                    data: null,
                },
            },
        });
        expect(result).toMatchObject({
            kind: "participant",
            action: "join",
            offsetSec: 42.5,
            participant: { id: "200", stableId: null, name: "Alex Kim", isHost: false },
        });
    });

    it("turns a chat message into a chat event", () => {
        const result = normalizeRecallEvent({
            event: "participant_events.chat_message",
            data: {
                bot,
                recording,
                data: {
                    action: "chat_message",
                    participant: signedIn,
                    timestamp: { relative: 155.6, absolute: "2026-12-21T19:36:13.616Z" },
                    data: { text: "@scribe status", to: "everyone" },
                },
            },
        });
        expect(result).toMatchObject({ kind: "chat", text: "@scribe status", to: "everyone" });
    });

    it("turns a bot status webhook into a bot_status event with its metadata", () => {
        const result = normalizeRecallEvent({
            event: "bot.call_ended",
            data: {
                bot,
                data: {
                    code: "call_ended",
                    sub_code: "bot_received_leave_call",
                    updated_at: "2026-12-21T19:39:53.000Z",
                },
            },
        });
        expect(result).toMatchObject({
            kind: "bot_status",
            botId: "bot-1",
            code: "call_ended",
            subCode: "bot_received_leave_call",
        });
        expect(result.kind === "bot_status" && incidentIdFromMetadata(result.metadata)).toBe(
            "inc-1",
        );
    });

    it("keeps unknown status codes instead of rejecting them", () => {
        const result = normalizeRecallEvent({
            event: "bot.some_future_status",
            data: {
                bot,
                data: {
                    code: "some_future_status",
                    sub_code: null,
                    updated_at: "2026-12-21T19:40:00Z",
                },
            },
        });
        expect(result).toMatchObject({ kind: "bot_status", code: "some_future_status" });
    });

    it("maps transcript.done to an artifact status", () => {
        const result = normalizeRecallEvent({
            event: "transcript.done",
            data: {
                bot,
                recording,
                transcript: { id: "tr-1", metadata: {} },
                data: { code: "done", sub_code: null, updated_at: "2026-12-21T19:39:55Z" },
            },
        });
        expect(result).toMatchObject({
            kind: "artifact_status",
            artifact: "transcript",
            code: "done",
            // Kept for Retrieve Transcript after the call.
            botId: "bot-1",
            transcriptId: "tr-1",
            recordingId: "rec-1",
        });
    });

    it("translates Recall's stored transcript JSON into segments", () => {
        const stored = StoredTranscriptSchema.parse([
            {
                participant: signedIn,
                language_code: "en",
                words: [
                    {
                        text: "rollback",
                        start_timestamp: { relative: 30.1, absolute: null },
                        end_timestamp: { relative: 30.5, absolute: null },
                    },
                    {
                        text: "completed",
                        start_timestamp: { relative: 30.6, absolute: null },
                        end_timestamp: { relative: 31.2, absolute: null },
                    },
                ],
            },
            { participant: signedIn, language_code: "en", words: [] },
        ]);
        expect(normalizeStoredTranscript(stored)).toEqual([
            {
                participant: {
                    id: "100",
                    stableId: "static-abc",
                    name: "Jordan Lee",
                    isHost: true,
                },
                words: [
                    { text: "rollback", startedAt: null, startOffsetSec: 30.1, endOffsetSec: 30.5 },
                    {
                        text: "completed",
                        startedAt: null,
                        startOffsetSec: 30.6,
                        endOffsetSec: 31.2,
                    },
                ],
            },
        ]);
    });

    it("never throws on malformed input", () => {
        expect(normalizeRecallEvent(null)).toMatchObject({ kind: "ignored" });
        expect(normalizeRecallEvent({ event: "transcript.data", data: {} })).toMatchObject({
            kind: "ignored",
            event: "transcript.data",
        });
        expect(normalizeRecallEvent({ event: "something.else", data: { bot } })).toMatchObject({
            kind: "ignored",
            botId: "bot-1",
        });
    });
});
