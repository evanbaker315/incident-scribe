import "dotenv/config";
import { z } from "zod";

/**
 * Environment configuration.
 *
 * Every Recall and model setting is optional so the app can start with no
 * credentials at all and run the simulated incident. `liveMode()` reports
 * whether a real meeting can be captured and, if not, which settings are
 * missing.
 */

// A blank line such as `RECALL_API_KEY=` in .env means "not set".
const optional = z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().trim().optional(),
);

// An http(s) URL. The value is never echoed in a validation error.
const webhookUrl = z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
        .string()
        .trim()
        .refine((value) => URL.canParse(value) && /^https?:$/.test(new URL(value).protocol), {
            message: "must be an http(s) URL",
        })
        .optional(),
);

const port = (fallback: number) => z.coerce.number().int().min(1).max(65535).default(fallback);

const EnvSchema = z.object({
    // Recall.ai. The region is part of every API URL, e.g. https://us-west-2.recall.ai
    RECALL_REGION: optional,
    RECALL_API_KEY: optional,
    // The workspace verification secret (starts with "whsec_"). Recall only
    // signs webhooks once this secret has been created in the dashboard.
    RECALL_WEBHOOK_SECRET: optional,
    // Public HTTPS base URL that forwards to WEBHOOK_PORT, e.g. an ngrok domain.
    PUBLIC_URL: optional,
    BOT_NAME: z.string().trim().min(1).default("Incident Scribe"),

    // Runtime model calls. These are the app's own calls to the Anthropic API.
    ANTHROPIC_API_KEY: optional,
    LLM_MODEL: z.string().trim().min(1).default("claude-haiku-5-5"),
    LLM_MODEL_POSTMORTEM: optional,

    // Two listeners: only WEBHOOK_PORT should ever be reachable from the internet.
    WEBHOOK_PORT: port(4000),
    APP_PORT: port(4001),

    DATABASE_PATH: z.string().trim().min(1).default("./data/incident-scribe.db"),

    // Stored webhook bodies are replaced with {"expired":true} after this
    // many hours (rows are kept so retries are still recognized).
    EXPIRE_UNMATCHED_PAYLOADS_AFTER_HOURS: z.coerce.number().positive().default(24),
    EXPIRE_PROCESSED_PAYLOADS_AFTER_HOURS: z.coerce
        .number()
        .positive()
        .default(24 * 7),
    // Optional external outputs. The webhook URLs are secrets: anyone holding
    // one can post to the channel. They are never logged or sent to the browser;
    // only the labels (e.g. "#incidents-test") are shown.
    SLACK_WEBHOOK_URL: webhookUrl,
    DISCORD_WEBHOOK_URL: webhookUrl,
    SLACK_LABEL: optional,
    DISCORD_LABEL: optional,
    // Replay sends nothing anywhere unless this is 1. Then its posts are
    // prefixed "[Simulated]".
    REPLAY_SEND_OUTPUTS: z.preprocess(
        (value) => (typeof value === "string" ? value.trim() === "1" : value),
        z.boolean().default(false),
    ),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
    const parsed = EnvSchema.safeParse(source);
    if (!parsed.success) {
        // zod reports variable names and what is wrong with them, never the values.
        const problems = parsed.error.issues
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
            .join("; ");
        throw new Error(`Invalid environment configuration. ${problems}`);
    }
    return parsed.data;
}

export interface LiveMode {
    enabled: boolean;
    /** Names of the missing settings. Values are never included. */
    reason: string | null;
}

const LIVE_SETTINGS = [
    "RECALL_REGION",
    "RECALL_API_KEY",
    "RECALL_WEBHOOK_SECRET",
    "PUBLIC_URL",
] as const;

/** Live capture needs all four Recall settings. Replay needs none of them. */
export function liveMode(env: Env): LiveMode {
    const missing = LIVE_SETTINGS.filter((name) => !env[name]);
    if (missing.length === 0) {
        return { enabled: true, reason: null };
    }
    return { enabled: false, reason: `Missing ${missing.join(", ")} in .env` };
}

/** PUBLIC_URL without a trailing slash, so routes can be appended safely. */
export function publicBaseUrl(env: Env): string | null {
    return env.PUBLIC_URL ? env.PUBLIC_URL.replace(/\/+$/, "") : null;
}
