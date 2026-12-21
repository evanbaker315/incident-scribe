import type { OutputTargetName } from "../store/outputDeliveries";

/**
 * What every external output (Slack, Discord) implements, and the one HTTP
 * call they share.
 *
 * A target turns a destination-neutral OutputMessage into its own request
 * body (render) and posts a stored body to its webhook (send). The webhook
 * URL is a secret: it lives in a private field of the target, is used only
 * as the fetch address, and never appears in a return value, error or log.
 */

/** Placed after an @ so "@here" no longer reads as a mention. */
export const ZERO_WIDTH_SPACE = "\u200b";

export type OutputEvent = "recording_started" | "catchup" | "postmortem";

/**
 * What to post, before any destination formatting. Every string may contain
 * text from the meeting (titles, names, transcript quotes), so each target
 * sanitizes all of it when rendering.
 */
export interface OutputMessage {
    event: OutputEvent;
    headline: string;
    fields: { label: string; value: string }[];
    /** Longer Markdown text: the catch-up or the postmortem draft. */
    body: string | null;
    footer: string;
}

export type SendOutcome =
    | { kind: "delivered" }
    /** Not posted, and safe to try again: 429, 5xx, or the connection never opened. */
    | { kind: "retryable"; error: string; retryAfterMs: number | null }
    /** The destination refused it (4xx). Sending the same body again would fail again. */
    | { kind: "failed"; error: string }
    /** The request went out but no answer came back. It may or may not have been posted. */
    | { kind: "ambiguous"; error: string };

export interface OutputTarget {
    readonly name: OutputTargetName;
    /** Display name such as "#incidents-test". Never the URL. */
    readonly label: string | null;
    render(message: OutputMessage): unknown;
    send(payload: unknown): Promise<SendOutcome>;
}

export interface WebhookPostOptions {
    /** A network timeout, not incident logic, so it uses a real timer. */
    timeoutMs: number;
}

/**
 * Connection errors that mean the request never left this machine, so
 * retrying cannot cause a duplicate. Anything else after the request started
 * (a reset, a timeout) is ambiguous.
 */
const NOT_SENT_CODES = new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
]);

/** POSTs a JSON body to an incoming-webhook URL and classifies the result. */
export async function postWebhook(
    url: string,
    payload: unknown,
    options: WebhookPostOptions,
): Promise<SendOutcome> {
    let response: Response;
    try {
        response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(options.timeoutMs),
        });
    } catch (error) {
        // Only error names and codes are reported: messages can include the address.
        const code = errorCode(error);
        if (code && NOT_SENT_CODES.has(code)) {
            return { kind: "retryable", error: `Could not connect (${code})`, retryAfterMs: null };
        }
        const name = error instanceof Error ? error.name : "unknown error";
        return {
            kind: "ambiguous",
            error: `No response (${code ?? name}). It may or may not have been posted.`,
        };
    }

    if (response.ok) {
        // The body is not needed; read it so the connection can be reused.
        await response.text().catch(() => undefined);
        return { kind: "delivered" };
    }
    const detail = scrub(await response.text().catch(() => ""), url);
    const error = `HTTP ${response.status}${detail ? `: ${detail}` : ""}`;
    if (response.status === 429 || response.status >= 500) {
        return {
            kind: "retryable",
            error,
            retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
        };
    }
    return { kind: "failed", error };
}

/** Retry-After in seconds. Discord sends fractions, e.g. "0.75". */
export function parseRetryAfter(value: string | null): number | null {
    if (value === null || value.trim() === "") return null;
    const seconds = Number(value);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
}

/**
 * Shortens text to `max` characters including `suffix`, without leaving half
 * a surrogate pair or half an HTML entity (Slack's &amp;) at the end.
 */
export function truncate(text: string, max: number, suffix = "…"): string {
    if (text.length <= max) return text;
    const cut = text
        .slice(0, Math.max(0, max - suffix.length))
        .replace(/[\uD800-\uDBFF]$/, "")
        .replace(/&[a-z#0-9]*$/i, "");
    return cut + suffix;
}

/** Error bodies are shown in diagnostics; keep them short and never echo the URL. */
function scrub(text: string, url: string): string {
    let scrubbed = text.split(url).join("[webhook URL]");
    // The secret part of a webhook URL is its path.
    const path = URL.canParse(url) ? new URL(url).pathname : "";
    if (path.length > 1) scrubbed = scrubbed.split(path).join("[webhook path]");
    return scrubbed.replace(/\s+/g, " ").trim().slice(0, 200);
}

function errorCode(error: unknown): string | null {
    const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
    const code = cause?.code ?? (error as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : null;
}
