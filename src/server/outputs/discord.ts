import {
    postWebhook,
    truncate,
    type OutputMessage,
    type OutputTarget,
    type SendOutcome,
    type WebhookPostOptions,
    ZERO_WIDTH_SPACE,
} from "./target";

/**
 * Posts to a Discord webhook as a message with one embed.
 *
 * Meeting text is untrusted:
 *   - allowed_mentions: {parse: []} tells Discord not to ping anyone, whatever
 *     the text says;
 *   - @everyone and @here also get a zero-width space so they do not even
 *     look like mentions;
 *   - every [, ] and \ is backslash-escaped, so a quote from the call cannot
 *     form a masked link [label](url) that shows one address and goes to
 *     another. Escaping each character, rather than matching whole links,
 *     also covers nested brackets like [[label]](url).
 * Text is trimmed to Discord's limits (content 2,000, embed description 4,096).
 */

export const DISCORD_CONTENT_LIMIT = 2000;
export const DISCORD_DESCRIPTION_LIMIT = 4096;
const DISCORD_FIELD_NAME_LIMIT = 256;
const DISCORD_FIELD_VALUE_LIMIT = 1024;
const DISCORD_FOOTER_LIMIT = 2048;

export class DiscordTarget implements OutputTarget {
    readonly name = "discord" as const;
    readonly #url: string;

    constructor(
        url: string,
        readonly label: string | null,
        private readonly options: WebhookPostOptions,
    ) {
        this.#url = url;
    }

    render(message: OutputMessage): unknown {
        const embed: Record<string, unknown> = {
            footer: { text: truncate(discordEscape(message.footer), DISCORD_FOOTER_LIMIT) },
        };
        if (message.body) {
            embed.description = truncate(
                discordEscape(message.body),
                DISCORD_DESCRIPTION_LIMIT,
                "\n… (trimmed; the full text is in Incident Scribe)",
            );
        }
        if (message.fields.length > 0) {
            embed.fields = message.fields.map((field) => ({
                name: truncate(discordEscape(field.label), DISCORD_FIELD_NAME_LIMIT),
                value: truncate(discordEscape(field.value), DISCORD_FIELD_VALUE_LIMIT),
                inline: true,
            }));
        }
        return {
            content: truncate(discordEscape(message.headline), DISCORD_CONTENT_LIMIT),
            embeds: [embed],
            allowed_mentions: { parse: [] },
        };
    }

    send(payload: unknown): Promise<SendOutcome> {
        return postWebhook(this.#url, payload, this.options);
    }
}

/** Neutralizes broadcast mentions and masked links. */
export function discordEscape(text: string): string {
    return (
        text
            .replace(/@(everyone|here)\b/gi, `@${ZERO_WIDTH_SPACE}$1`)
            // Backslashes too: otherwise "\[" in the input becomes "\\[", an
            // escaped backslash followed by a live bracket.
            .replace(/[[\]\\]/g, "\\$&")
    );
}
