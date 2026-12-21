import type { ChatMessage, Incident, Postmortem } from "../../shared/domain";
import type { OutputMessage } from "./target";

/**
 * The three updates this app posts, in destination-neutral form. Slack and
 * Discord each render and sanitize them (slack.ts, discord.ts).
 */

const FOOTER = "Posted by Incident Scribe. AI-assisted; check the evidence before acting on it.";

export function recordingStartedMessage(incident: Incident): OutputMessage {
    return {
        event: "recording_started",
        headline: headline(incident, `Incident Scribe is recording: ${incident.title}`),
        fields: incidentFields(incident),
        body: null,
        footer: FOOTER,
    };
}

export function catchupMessage(incident: Incident, message: ChatMessage): OutputMessage {
    return {
        event: "catchup",
        headline: headline(incident, `Catch-up posted in the meeting: ${incident.title}`),
        fields: [],
        body: message.text,
        footer: FOOTER,
    };
}

export function postmortemMessage(incident: Incident, postmortem: Postmortem): OutputMessage {
    return {
        event: "postmortem",
        headline: headline(
            incident,
            `Postmortem draft ready: ${incident.title} (revision ${postmortem.revision})`,
        ),
        fields: incidentFields(incident),
        body: postmortem.markdown,
        footer: `${FOOTER} This is a draft for human review.`,
    };
}

/** Replay posts only when REPLAY_SEND_OUTPUTS=1, and then always says it is simulated. */
function headline(incident: Incident, text: string): string {
    return incident.mode === "replay" ? `[Simulated] ${text}` : text;
}

function incidentFields(incident: Incident): OutputMessage["fields"] {
    const fields: OutputMessage["fields"] = [];
    if (incident.severity) fields.push({ label: "Severity", value: incident.severity });
    if (incident.service) fields.push({ label: "Service", value: incident.service });
    return fields;
}
