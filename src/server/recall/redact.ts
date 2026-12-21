/**
 * Redacts a Recall webhook payload for the diagnostics page, so it is safe to
 * show on a screen share. This is the default view; the raw payload is only
 * returned for one event at a time, on request (?reveal=1).
 *
 *   participant names            -> initials ("Jordan Lee" -> "J.L.")
 *   transcript and chat text     -> "[N words]"
 *   meeting URLs and other URLs  -> host only ("https://meet.google.com/…")
 *   the tunnel host (PUBLIC_URL) -> "[tunnel]"
 *   pre-signed download URLs     -> removed
 *   metadata values              -> removed, except metadata.incident_id
 *   e-mail addresses             -> removed from every string, under any key
 *   meeting codes and passwords  -> removed
 *   IDs, event names, status codes and timestamps -> kept
 *
 * Most rules go by field name; URLs and e-mail addresses are also caught by
 * value shape. None depend on the event type, so a payload this app does not
 * know yet gets the same treatment. Free text under a key these rules do not
 * know is still shown (minus e-mails, URLs and the tunnel host). That is why
 * metadata is removed wholesale: the status endpoint receives events for every
 * bot in the Recall workspace, and other apps store whatever they like there.
 *
 * Recall documents download URLs under keys ending in "download_url"
 * (https://docs.recall.ai/docs/receive-a-recording, meeting-participants-events)
 * and a metadata object on bots and artifacts (bot, recording, realtime_endpoint).
 */

export interface RedactOptions {
    /** Host name of PUBLIC_URL, masked wherever it appears. null when not configured. */
    tunnelHost: string | null;
}

const NAME_KEYS = new Set(["name", "bot_name", "speaker", "sender"]);
const TEXT_KEYS = new Set(["text", "message"]);
const REMOVED_KEYS = new Set(["email", "meeting_id", "meeting_password", "password"]);
/** The metadata this app sets on its own bots (recall/client.ts); diagnostics needs it. */
const KEPT_METADATA_KEYS = new Set(["incident_id"]);
const METADATA_REMOVED = "[metadata removed]";
const EMAIL_REMOVED = "[e-mail removed]";
// Deliberately loose: a false positive hides a little text, a miss leaks an address.
const EMAIL_PATTERN = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

/** Query parameters that mark a URL as pre-signed (S3, CloudFront, GCS, Azure). */
const SIGNING_PARAMS = [
    "x-amz-signature",
    "x-amz-credential",
    "x-amz-security-token",
    "signature",
    "key-pair-id",
    "x-goog-signature",
    "googleaccessid",
    "sig",
    "token",
];

export function redactPayload(body: unknown, options: RedactOptions): unknown {
    return redactValue(body, null, options);
}

function redactValue(value: unknown, key: string | null, options: RedactOptions): unknown {
    if (key?.toLowerCase() === "metadata" && value !== null) return redactMetadata(value, options);
    if (Array.isArray(value)) {
        // Transcript words: one object per word, each with its text.
        if (key === "words") return wordCount(value.length);
        return value.map((item) => redactValue(item, null, options));
    }
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, redactValue(v, k, options)]),
        );
    }
    if (typeof value !== "string") return value;

    const field = key?.toLowerCase() ?? "";
    if (field.endsWith("download_url")) return "[download URL removed]";
    if (REMOVED_KEYS.has(field)) return "[removed]";
    if (NAME_KEYS.has(field)) return initials(value);
    if (TEXT_KEYS.has(field)) return wordCount(countWords(value));
    if (/^https?:\/\//i.test(value)) return redactUrl(value, options);
    return scrubEmails(maskTunnel(value, options));
}

/** Keeps each key, so the shape stays visible, but not what another app stored. */
function redactMetadata(value: unknown, options: RedactOptions): unknown {
    if (typeof value !== "object" || Array.isArray(value)) return METADATA_REMOVED;
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [
            k,
            KEPT_METADATA_KEYS.has(k) ? redactValue(v, k, options) : METADATA_REMOVED,
        ]),
    );
}

export function scrubEmails(text: string): string {
    return text.replace(EMAIL_PATTERN, EMAIL_REMOVED);
}

/** "Jordan Lee" -> "J.L."; a name with no letters becomes "?". */
export function initials(name: string): string {
    const letters = name
        .split(/[\s._-]+/)
        .map((part) => part.match(/\p{L}|\p{N}/u)?.[0]?.toUpperCase())
        .filter(Boolean);
    return letters.length > 0 ? `${letters.join(".")}.` : "?";
}

export function wordCount(n: number): string {
    return `[${n} word${n === 1 ? "" : "s"}]`;
}

export function countWords(text: string): number {
    return text.split(/\s+/).filter(Boolean).length;
}

function redactUrl(value: string, options: RedactOptions): string {
    if (!URL.canParse(value)) return "[URL removed]";
    const url = new URL(value);
    const params = [...url.searchParams.keys()].map((k) => k.toLowerCase());
    if (params.some((p) => SIGNING_PARAMS.includes(p))) return "[pre-signed URL removed]";
    if (options.tunnelHost && url.hostname === options.tunnelHost) {
        // The path is this app's own route and safe to show; the host is not.
        return `${url.protocol}//[tunnel]${url.pathname}`;
    }
    return url.pathname === "/" && !url.search ? url.origin : `${url.origin}/…`;
}

function maskTunnel(value: string, options: RedactOptions): string {
    return options.tunnelHost ? value.replaceAll(options.tunnelHost, "[tunnel]") : value;
}
