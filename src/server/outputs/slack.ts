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
 * Posts to a Slack incoming webhook as Block Kit.
 *
 * Meeting text is untrusted, and Slack turns some text into pings or links.
 * Everything is escaped before it is placed in a block:
 *   - & < > become &amp; &lt; &gt;, which also defuses <!channel>, <!here>,
 *     <@U123> and <url|label> links;
 *   - @here, @channel and @everyone get a zero-width space after the @;
 *   - the request sets parse: "none" so Slack does not link names or channels.
 * Each text block is trimmed to Slack's 3,000-character limit.
 */

/** Slack's limit for a section block's text. */
export const SLACK_TEXT_LIMIT = 3000;
/** Slack's limit for one section field. */
const SLACK_FIELD_LIMIT = 2000;

export class SlackTarget implements OutputTarget {
    readonly name = "slack" as const;
    readonly #url: string;

    constructor(
        url: string,
        readonly label: string | null,
        private readonly options: WebhookPostOptions,
    ) {
        this.#url = url;
    }

    render(message: OutputMessage): unknown {
        const blocks: unknown[] = [section(`*${slackEscape(message.headline)}*`)];
        if (message.fields.length > 0) {
            blocks.push({
                type: "section",
                fields: message.fields.map((field) => ({
                    type: "mrkdwn",
                    text: truncate(
                        `*${slackEscape(field.label)}*\n${slackEscape(field.value)}`,
                        SLACK_FIELD_LIMIT,
                    ),
                })),
            });
        }
        if (message.body) blocks.push(section(markdownToMrkdwn(slackEscape(message.body))));
        blocks.push({
            type: "context",
            elements: [{ type: "mrkdwn", text: truncate(slackEscape(message.footer), 300) }],
        });
        return {
            // Shown in notifications and by clients that cannot render blocks.
            text: truncate(slackEscape(message.headline), SLACK_TEXT_LIMIT),
            parse: "none",
            blocks,
        };
    }

    send(payload: unknown): Promise<SendOutcome> {
        return postWebhook(this.#url, payload, this.options);
    }
}

/** Escapes Slack's control characters and neutralizes broadcast mentions. */
export function slackEscape(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/@(here|channel|everyone)\b/gi, `@${ZERO_WIDTH_SPACE}$1`);
}

function section(text: string) {
    return {
        type: "section",
        text: {
            type: "mrkdwn",
            text: truncate(
                text,
                SLACK_TEXT_LIMIT,
                "\n… (trimmed; the full text is in Incident Scribe)",
            ),
        },
    };
}

/** Enough Markdown-to-mrkdwn for the postmortem: headings and bold. */
function markdownToMrkdwn(text: string): string {
    return text.replace(/^#{1,6}\s+(.+)$/gm, "*$1*").replace(/\*\*(.+?)\*\*/g, "*$1*");
}
