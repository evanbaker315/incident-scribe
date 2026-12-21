import { buildCreateBotRequest } from "./client";

/**
 * The Create Bot request this app sends for an incident, as a curl command a
 * developer can copy and run on their own.
 *
 * Secrets and meeting details are shell variables, never values:
 *   $RECALL_API_KEY  the API key
 *   $MEETING_URL     the meeting link
 *   $PUBLIC_URL      the tunnel URL that forwards to the webhook port
 *
 * The body comes from buildCreateBotRequest(), the same function the client
 * uses, so the command always matches what was actually sent. The
 * Idempotency-Key header is left out on purpose: reusing the incident's key
 * within an hour would return the original bot instead of creating one.
 */

const MEETING_URL = "__MEETING_URL__";
const PUBLIC_URL = "__PUBLIC_URL__";

export function buildCreateBotCurl(input: {
    region: string | null;
    incidentId: string;
    botName: string;
}): string {
    const body = buildCreateBotRequest({
        meetingUrl: MEETING_URL,
        incidentId: input.incidentId,
        botName: input.botName,
        publicUrl: PUBLIC_URL,
    });
    // The body goes in an unquoted heredoc so the shell fills in the
    // variables. Escape anything else the shell would interpret.
    const json = JSON.stringify(body, null, 2)
        .replace(/[\\`$]/g, (c) => `\\${c}`)
        .replaceAll(MEETING_URL, "$MEETING_URL")
        .replaceAll(PUBLIC_URL, "$PUBLIC_URL");
    const host = input.region ? `${input.region}.recall.ai` : "$RECALL_REGION.recall.ai";
    return [
        `curl -X POST "https://${host}/api/v1/bot/" \\`,
        `  -H "Authorization: $RECALL_API_KEY" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  --data @- <<EOF`,
        json,
        "EOF",
    ].join("\n");
}
