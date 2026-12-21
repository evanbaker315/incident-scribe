import { describe, expect, it } from "vitest";
import { initials, redactPayload } from "./redact";

const options = { tunnelHost: "scribe-demo.example.test" };

describe("payload redaction", () => {
    it("turns participant names into initials", () => {
        const out = redactPayload(
            { data: { participant: { id: 100, name: "Jordan Lee", is_host: true } } },
            options,
        );
        expect(out).toEqual({ data: { participant: { id: 100, name: "J.L.", is_host: true } } });
        expect(initials("priya")).toBe("P.");
        expect(initials("  ")).toBe("?");
    });

    it("turns transcript words and chat text into word counts", () => {
        const transcript = redactPayload(
            {
                event: "transcript.data",
                data: {
                    data: {
                        words: [
                            { text: "error", start_timestamp: { relative: 1 } },
                            { text: "rate", start_timestamp: { relative: 1.3 } },
                        ],
                    },
                },
            },
            options,
        );
        expect(transcript).toEqual({
            event: "transcript.data",
            data: { data: { words: "[2 words]" } },
        });

        const chat = redactPayload(
            { data: { data: { data: { text: "@scribe what has been tried", to: "everyone" } } } },
            options,
        );
        expect(chat).toEqual({ data: { data: { data: { text: "[5 words]", to: "everyone" } } } });
    });

    it("keeps only the host of a meeting URL", () => {
        const out = redactPayload(
            { meeting_url: "https://meet.google.com/abc-defg-hij", home: "https://recall.ai" },
            options,
        );
        expect(out).toEqual({
            meeting_url: "https://meet.google.com/…",
            home: "https://recall.ai",
        });
    });

    it("masks the tunnel host wherever it appears", () => {
        const out = redactPayload(
            {
                url: "https://scribe-demo.example.test/webhooks/recall/realtime",
                note: "sent to scribe-demo.example.test",
            },
            options,
        );
        expect(out).toEqual({
            url: "https://[tunnel]/webhooks/recall/realtime",
            note: "sent to [tunnel]",
        });
    });

    it("removes pre-signed download URLs", () => {
        const out = redactPayload(
            {
                data: {
                    download_url: "https://files.example.test/t.json",
                    participants_download_url: "https://files.example.test/p.json",
                    other: "https://bucket.s3.amazonaws.com/a.mp4?X-Amz-Signature=abc&X-Amz-Expires=60",
                },
            },
            options,
        );
        expect(out).toEqual({
            data: {
                download_url: "[download URL removed]",
                participants_download_url: "[download URL removed]",
                other: "[pre-signed URL removed]",
            },
        });
    });

    it("keeps IDs, event names, codes and timestamps", () => {
        const body = {
            event: "bot.in_call_recording",
            data: {
                bot: { id: "bot_123", metadata: { incident_id: "inc_abc" } },
                recording: { id: "rec_456" },
                data: {
                    code: "in_call_recording",
                    sub_code: null,
                    updated_at: "2026-03-04T10:00:00Z",
                },
            },
        };
        expect(redactPayload(body, options)).toEqual(body);
    });

    it("removes e-mail addresses and meeting codes", () => {
        expect(
            redactPayload({ email: "a@b.example", meeting_id: "abc-defg-hij" }, options),
        ).toEqual({ email: "[removed]", meeting_id: "[removed]" });
    });

    it("removes every metadata value except incident_id", () => {
        // Another app's bot in the same Recall workspace, seen on the status endpoint.
        const out = redactPayload(
            {
                event: "bot.done",
                data: {
                    bot: {
                        id: "bot_other",
                        metadata: {
                            user_email: "jordan.lee@example.com",
                            meeting_title: "Acme layoffs planning",
                            customer: "Jordan Lee",
                            seats: 12,
                            nested: { note: "board only" },
                            incident_id: "inc_abc",
                        },
                    },
                    recording: { id: "rec_1", metadata: { project: "Acme" } },
                    realtime_endpoint: { id: "re_1", metadata: ["Acme", "layoffs"] },
                },
            },
            options,
        );
        expect(out).toEqual({
            event: "bot.done",
            data: {
                bot: {
                    id: "bot_other",
                    metadata: {
                        user_email: "[metadata removed]",
                        meeting_title: "[metadata removed]",
                        customer: "[metadata removed]",
                        seats: "[metadata removed]",
                        nested: "[metadata removed]",
                        incident_id: "inc_abc",
                    },
                },
                recording: { id: "rec_1", metadata: { project: "[metadata removed]" } },
                realtime_endpoint: { id: "re_1", metadata: "[metadata removed]" },
            },
        });
        expect(JSON.stringify(out)).not.toMatch(/jordan|acme|layoffs|board/i);
    });

    it("removes e-mail addresses from any string, under any key", () => {
        const out = redactPayload(
            {
                data: {
                    sub_code: "kicked by jordan.lee@example.com",
                    unknown_field: "contact ops+oncall@payments.example.co.uk or Priya",
                    list: ["priya@example.test"],
                    metadata: { incident_id: "inc_abc a@b.example" },
                },
            },
            options,
        );
        expect(out).toEqual({
            data: {
                sub_code: "kicked by [e-mail removed]",
                unknown_field: "contact [e-mail removed] or Priya",
                list: ["[e-mail removed]"],
                metadata: { incident_id: "inc_abc [e-mail removed]" },
            },
        });
    });
});
