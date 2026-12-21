import crypto from "node:crypto";

/**
 * Verifies that a webhook really came from Recall.ai.
 *
 * Recall signs every webhook with your workspace verification secret and
 * sends three headers:
 *
 *   webhook-id         unique per message, and the same on every retry
 *   webhook-timestamp  Unix seconds when the message was sent
 *   webhook-signature  one or more space-separated "v1,<base64 signature>"
 *
 * The signature is HMAC-SHA256 over "{id}.{timestamp}.{raw body}", keyed with
 * the base64-decoded part of the secret after the "whsec_" prefix.
 *
 * This must run on the raw request body, before any JSON parsing: re-encoding
 * parsed JSON can change whitespace or key order and break the signature.
 *
 * Docs: https://docs.recall.ai/docs/authenticating-requests-from-recallai
 */

export class WebhookVerificationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WebhookVerificationError";
    }
}

/**
 * How far a message's timestamp may be from our clock. Rejecting old messages
 * stops someone who captured a valid signed request from replaying it later.
 */
export const TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

const SECRET_PREFIX = "whsec_";

export type HeaderBag = Record<string, string | string[] | undefined>;

export interface VerifiedWebhook {
    /** The message ID. Stable across Recall's retries, so it is the dedupe key. */
    id: string;
    /** When Recall sent the message, in Unix seconds. */
    timestamp: number;
}

export function verifyRecallWebhook(args: {
    secret: string;
    headers: HeaderBag;
    rawBody: string;
    /** Current time in milliseconds. Injectable so tests do not depend on the wall clock. */
    nowMs?: number;
}): VerifiedWebhook {
    const { secret, headers, rawBody, nowMs = Date.now() } = args;

    // Never put the secret in an error message: errors end up in logs.
    if (!secret.startsWith(SECRET_PREFIX)) {
        throw new WebhookVerificationError(
            `The verification secret is missing or does not start with "${SECRET_PREFIX}"`,
        );
    }

    // Accounts created before December 15, 2025 receive "svix-*" header names
    // on dashboard webhooks. The signing scheme is the same.
    const id = header(headers, "webhook-id") ?? header(headers, "svix-id");
    const timestampHeader =
        header(headers, "webhook-timestamp") ?? header(headers, "svix-timestamp");
    const signatureHeader =
        header(headers, "webhook-signature") ?? header(headers, "svix-signature");

    if (!id || !timestampHeader || !signatureHeader) {
        throw new WebhookVerificationError(
            "Missing signature headers. Recall only signs requests after a workspace secret has been created in the dashboard.",
        );
    }

    const timestamp = Number(timestampHeader);
    if (!Number.isFinite(timestamp)) {
        throw new WebhookVerificationError("The webhook timestamp is not a number");
    }
    if (Math.abs(nowMs / 1000 - timestamp) > TIMESTAMP_TOLERANCE_SECONDS) {
        throw new WebhookVerificationError("The webhook timestamp is outside the allowed window");
    }

    const key = Buffer.from(secret.slice(SECRET_PREFIX.length), "base64");
    const expected = crypto
        .createHmac("sha256", key)
        .update(`${id}.${timestampHeader}.${rawBody}`)
        .digest();

    // After a secret rotation Recall sends one signature per active secret, so
    // any one of them matching is enough.
    for (const candidate of signatureHeader.split(" ")) {
        const [version, signature] = candidate.split(",");
        if (version !== "v1" || !signature) {
            continue;
        }
        const provided = Buffer.from(signature, "base64");
        // timingSafeEqual throws on different lengths, so check that first.
        if (provided.length === expected.length && crypto.timingSafeEqual(provided, expected)) {
            return { id, timestamp };
        }
    }

    throw new WebhookVerificationError("No signature matched the request body");
}

function header(headers: HeaderBag, name: string): string | undefined {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
}

/**
 * Signs a payload the same way Recall does. Used by tests and local tooling to
 * produce requests that verifyRecallWebhook accepts.
 */
export function signRecallWebhook(args: {
    secret: string;
    id: string;
    timestamp: number;
    rawBody: string;
}): string {
    const key = Buffer.from(args.secret.slice(SECRET_PREFIX.length), "base64");
    const signature = crypto
        .createHmac("sha256", key)
        .update(`${args.id}.${args.timestamp}.${args.rawBody}`)
        .digest("base64");
    return `v1,${signature}`;
}
