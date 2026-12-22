import { definePlugin } from "../plugin";

/**
 * Example: reacting to the call. When an action item gets an owner (when it
 * is first recorded, or when someone takes it later), file a ticket for it.
 *
 * This example only logs. To create real tickets, replace the log line with
 * a call to your tracker, and keep it behind `ctx.mode === "live"` so a
 * simulated incident never files anything.
 */
export const actionTracker = definePlugin({
    name: "action-tracker",
    description: "Files a ticket when an action item gets an owner.",
    runInReplay: true, // safe: it only logs
    on: {
        actionChanged: async (ctx, { action, previous }) => {
            const newlyOwned = action.owner !== null && (previous?.owner ?? null) === null;
            if (!newlyOwned) return;

            ctx.log(`TICKET for ${action.owner}: ${action.description}`);

            // if (ctx.mode === "live") {
            //     await fetch(process.env.TICKETS_WEBHOOK_URL!, {
            //         method: "POST",
            //         headers: { "content-type": "application/json" },
            //         body: JSON.stringify({ title: action.description, assignee: action.owner }),
            //     });
            // }
        },
    },
});
