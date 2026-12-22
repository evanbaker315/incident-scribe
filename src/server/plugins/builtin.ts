import { renderCatchupMessage } from "../incidents/catchup";
import { definePlugin } from "./plugin";

/**
 * The scribe's own "@scribe status" and "@scribe actions", written with the
 * same plugin API as any other command. "@scribe help" is generated from the
 * registry (host.ts), and free-form questions go to the model (commands.ts).
 */
export const builtinCommands = definePlugin({
    name: "builtin",
    description: "The scribe's built-in status and action-item commands.",
    // Only reads the record and replies in chat, so it is safe in replay.
    runInReplay: true,
    commands: {
        status: {
            help: "the current situation",
            run: (ctx, { asker }) => {
                const { situation, timeline, actions } = ctx.record();
                return renderCatchupMessage({ names: [], situation, timeline, actions }).replace(
                    /^Incident Scribe catch-up \(visible to everyone\)\. Catch-up for anyone who just joined\./,
                    `Incident Scribe status for ${asker} (visible to everyone).`,
                );
            },
        },
        actions: {
            help: "open action items and their owners",
            run: (ctx) => {
                const open = ctx.record().actions.filter((action) => action.status !== "done");
                if (open.length === 0) return "No open action items have been recorded yet.";
                return [
                    "Open actions:",
                    ...open.map((a) => `- ${a.description} (${a.owner ?? "unassigned"})`),
                ].join("\n");
            },
        },
    },
});
