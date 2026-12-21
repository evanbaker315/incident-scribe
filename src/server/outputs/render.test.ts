import { describe, expect, it } from "vitest";
import {
    DiscordTarget,
    DISCORD_CONTENT_LIMIT,
    DISCORD_DESCRIPTION_LIMIT,
    discordEscape,
} from "./discord";
import { SlackTarget, SLACK_TEXT_LIMIT } from "./slack";
import { parseRetryAfter, truncate, type OutputMessage } from "./target";

/** Text a meeting could plausibly produce that would ping or mislead a channel. */
const HOSTILE =
    "page @here and @channel now, <!channel> <!here> <!everyone> @everyone <@U024BE7LH> " +
    "see [the dashboard](https://evil.example/login) & <https://evil.example|status page>";

function message(overrides: Partial<OutputMessage> = {}): OutputMessage {
    return {
        event: "catchup",
        headline: `Catch-up posted in the meeting: ${HOSTILE}`,
        fields: [{ label: "Service", value: HOSTILE }],
        body: HOSTILE,
        footer: "Posted by Incident Scribe.",
        ...overrides,
    };
}

const options = { timeoutMs: 1000 };

describe("Slack rendering", () => {
    const slack = new SlackTarget("https://hooks.slack.example/services/T/B/x", null, options);

    it("neutralizes every mention form and sends parse: none", () => {
        const payload = slack.render(message()) as { parse: string };
        const json = JSON.stringify(payload);

        expect(payload.parse).toBe("none");
        expect(json).not.toMatch(/@(here|channel|everyone)/);
        expect(json).not.toContain("<!");
        expect(json).not.toContain("<@");
        expect(json).not.toContain("<https://");
        // Escaped, not dropped: readers still see what was said.
        expect(json).toContain("&lt;!channel&gt;");
        expect(json).toContain("@\u200bhere");
        expect(json).toContain("&amp;");
    });

    it("keeps each text block within 3,000 characters", () => {
        const payload = slack.render(
            message({ headline: "x".repeat(5000), body: "& ".repeat(4000) }),
        ) as { text: string; blocks: { text?: { text: string } }[] };

        expect(payload.text.length).toBeLessThanOrEqual(SLACK_TEXT_LIMIT);
        for (const block of payload.blocks) {
            if (block.text) expect(block.text.text.length).toBeLessThanOrEqual(SLACK_TEXT_LIMIT);
        }
        // Never ends in half an entity such as "&am".
        const body = payload.blocks[2].text?.text ?? "";
        expect(body).toMatch(/full text is in Incident Scribe\)$/);
        expect(body).not.toMatch(/&[a-z]*\n…/);
    });
});

describe("Discord rendering", () => {
    const discord = new DiscordTarget("https://discord.example/api/webhooks/1/x", null, options);

    it("allows no mentions, escapes broadcasts and masks links", () => {
        const payload = discord.render(message()) as {
            allowed_mentions: unknown;
            content: string;
            embeds: { description: string }[];
        };
        const json = JSON.stringify(payload);

        expect(payload.allowed_mentions).toEqual({ parse: [] });
        expect(json).not.toMatch(/@(here|everyone)/);
        expect(payload.embeds[0].description).not.toContain("[the dashboard](");
        expect(payload.embeds[0].description).toContain("\\[the dashboard\\](https://evil.example");
    });

    it("escapes every bracket and backslash, so nested or pre-escaped links stay inert", () => {
        expect(discordEscape("see [[status page]](https://evil.example)")).toBe(
            "see \\[\\[status page\\]\\](https://evil.example)",
        );
        // A backslash in the input must not cancel the escape added after it.
        expect(discordEscape("\\[status\\](https://evil.example)")).toBe(
            "\\\\\\[status\\\\\\](https://evil.example)",
        );
        expect(discordEscape("[a [b] c](https://evil.example) ]]")).toBe(
            "\\[a \\[b\\] c\\](https://evil.example) \\]\\]",
        );
        // No unescaped bracket survives: each one is preceded by an odd number of backslashes.
        const out = discordEscape("x [[y]](u) \\\\[z](u) [w]\\(u)");
        for (const match of out.matchAll(/(\\*)[[\]]/g)) {
            expect(match[1].length % 2).toBe(1);
        }
    });

    it("trims content to 2,000 and the embed description to 4,096 characters", () => {
        const payload = discord.render(
            message({ headline: "y".repeat(3000), body: "z".repeat(10_000) }),
        ) as { content: string; embeds: { description: string }[] };

        expect(payload.content.length).toBe(DISCORD_CONTENT_LIMIT);
        expect(payload.embeds[0].description.length).toBe(DISCORD_DESCRIPTION_LIMIT);
    });
});

describe("helpers", () => {
    it("parses Retry-After in seconds, including Discord's fractions", () => {
        expect(parseRetryAfter("2")).toBe(2000);
        expect(parseRetryAfter("0.25")).toBe(250);
        expect(parseRetryAfter(null)).toBeNull();
        expect(parseRetryAfter("soon")).toBeNull();
    });

    it("truncates without splitting a surrogate pair", () => {
        expect(truncate("ab🙂cd", 4)).toBe("ab…");
        expect(truncate("short", 10)).toBe("short");
    });
});
