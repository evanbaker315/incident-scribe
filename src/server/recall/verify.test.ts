import { describe, expect, it } from "vitest";
import { signRecallWebhook, verifyRecallWebhook, WebhookVerificationError } from "./verify";

// A throwaway secret in Recall's format. Not a real credential.
const SECRET = `whsec_${Buffer.from("test-secret-for-unit-tests-only!").toString("base64")}`;
const OTHER_SECRET = `whsec_${Buffer.from("a-different-secret-entirely-1234").toString("base64")}`;
const NOW_MS = 1_766_340_000_000;
const NOW_S = NOW_MS / 1000;
const BODY = JSON.stringify({ event: "transcript.data", data: { text: "hello" } });

function signedHeaders(overrides: { secret?: string; timestamp?: number; body?: string } = {}) {
    const timestamp = overrides.timestamp ?? NOW_S;
    return {
        "webhook-id": "msg_test_1",
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signRecallWebhook({
            secret: overrides.secret ?? SECRET,
            id: "msg_test_1",
            timestamp,
            rawBody: overrides.body ?? BODY,
        }),
    };
}

describe("verifyRecallWebhook", () => {
    it("accepts a correctly signed request and returns its message id", () => {
        const result = verifyRecallWebhook({
            secret: SECRET,
            headers: signedHeaders(),
            rawBody: BODY,
            nowMs: NOW_MS,
        });
        expect(result).toEqual({ id: "msg_test_1", timestamp: NOW_S });
    });

    it("rejects a body that was changed after signing", () => {
        expect(() =>
            verifyRecallWebhook({
                secret: SECRET,
                headers: signedHeaders(),
                rawBody: BODY.replace("hello", "goodbye"),
                nowMs: NOW_MS,
            }),
        ).toThrow(WebhookVerificationError);
    });

    it("rejects a request signed with a different secret", () => {
        expect(() =>
            verifyRecallWebhook({
                secret: SECRET,
                headers: signedHeaders({ secret: OTHER_SECRET }),
                rawBody: BODY,
                nowMs: NOW_MS,
            }),
        ).toThrow(/No signature matched/);
    });

    it("rejects a request with no signature headers", () => {
        expect(() =>
            verifyRecallWebhook({ secret: SECRET, headers: {}, rawBody: BODY, nowMs: NOW_MS }),
        ).toThrow(/Missing signature headers/);
    });

    it("rejects a replayed request whose timestamp is too old", () => {
        const tenMinutesAgo = NOW_S - 10 * 60;
        expect(() =>
            verifyRecallWebhook({
                secret: SECRET,
                headers: signedHeaders({ timestamp: tenMinutesAgo }),
                rawBody: BODY,
                nowMs: NOW_MS,
            }),
        ).toThrow(/outside the allowed window/);
    });

    it("accepts any matching signature when several are sent after a secret rotation", () => {
        const headers = signedHeaders();
        const stale = signRecallWebhook({
            secret: OTHER_SECRET,
            id: "msg_test_1",
            timestamp: NOW_S,
            rawBody: BODY,
        });
        headers["webhook-signature"] = `${stale} ${headers["webhook-signature"]}`;

        expect(() =>
            verifyRecallWebhook({ secret: SECRET, headers, rawBody: BODY, nowMs: NOW_MS }),
        ).not.toThrow();
    });

    it("accepts the legacy svix-* header names", () => {
        const headers = signedHeaders();
        const legacy = {
            "svix-id": headers["webhook-id"],
            "svix-timestamp": headers["webhook-timestamp"],
            "svix-signature": headers["webhook-signature"],
        };
        expect(() =>
            verifyRecallWebhook({ secret: SECRET, headers: legacy, rawBody: BODY, nowMs: NOW_MS }),
        ).not.toThrow();
    });

    it("rejects a misconfigured secret without echoing it", () => {
        let message = "";
        try {
            verifyRecallWebhook({
                secret: "not-a-real-secret-value",
                headers: signedHeaders(),
                rawBody: BODY,
                nowMs: NOW_MS,
            });
        } catch (error) {
            message = (error as Error).message;
        }
        expect(message).toMatch(/does not start with "whsec_"/);
        expect(message).not.toContain("not-a-real-secret-value");
    });
});
