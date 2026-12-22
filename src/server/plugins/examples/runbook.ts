import { definePlugin } from "../plugin";

/**
 * Example: a chat command. "@scribe runbook" replies with the runbook for
 * the incident's service. Replace the URL with your wiki, or look the link up
 * in your service catalog.
 */
export const runbook = definePlugin({
    name: "runbook",
    description: "Links the runbook for the incident's service.",
    runInReplay: true, // it only replies in chat
    commands: {
        runbook: {
            help: "link to this service's runbook",
            run: (ctx) => {
                const service = ctx.incident.service ?? "general";
                return `Runbook for ${service}: https://wiki.example.com/runbooks/${encodeURIComponent(service)}`;
            },
        },
    },
});
