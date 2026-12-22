/**
 * Try your plugins without credentials or a meeting.
 *
 *   npm run plugins                    run the simulated incident, show what each plugin did
 *   npm run plugins -- runbook         ...then run "@scribe runbook" against it
 *   npm run plugins -- deploys 2h      ...with arguments, for a command that takes them
 *
 * It plays the same simulated incident as the dashboard's "Run simulated
 * incident" (src/server/replay/), on a virtual clock with the scripted model
 * and an in-memory database, so it takes about a second. Nothing is sent
 * anywhere: chat is simulated, and Slack and Discord are off. Plugins only
 * run here if they set `runInReplay: true` (see src/server/plugins/plugin.ts).
 */
import { createServer } from "../src/server/app";
import { loadEnv } from "../src/server/config/env";
import { parseCommand } from "../src/server/incidents/commands";
import { plugins } from "../src/server/plugins";

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;
const bold = (text: string) => `\x1b[1m${text}\x1b[0m`;

async function main(): Promise<void> {
    const app = createServer({
        // No credentials: the simulation needs none, and nothing leaves the machine.
        env: loadEnv({}),
        databasePath: ":memory:",
        llm: null,
        llmStatus: { mode: "none", model: null, reason: "simulation" },
        dashboardDir: null,
        pluginLog: (line) => console.log(`  ${line}`),
    });

    const inReplay = plugins.filter((plugin) => plugin.runInReplay).map((plugin) => plugin.name);
    const skipped = plugins.filter((plugin) => !plugin.runInReplay).map((plugin) => plugin.name);
    console.log(bold("Simulated incident") + dim(" (virtual clock, scripted model, nothing sent)"));
    console.log(`Plugins: ${inReplay.join(", ") || "none"}`);
    if (skipped.length > 0) {
        console.log(dim(`Not run in the simulation (no runInReplay): ${skipped.join(", ")}`));
    }
    console.log();

    const incident = await app.replay.runToCompletion();
    console.log();
    console.log(
        dim(
            `${incident.title} (${incident.service ?? "no service"}): ${app.store.listUtterances(incident.id).length} transcript lines, ${app.store.listActions(incident.id).length} actions, state ${incident.state}`,
        ),
    );

    const typed = process.argv.slice(2).join(" ").trim();
    if (typed) {
        const text = `@scribe ${typed}`;
        console.log();
        console.log(bold(text));
        const parsed = parseCommand(text, app.plugins);
        let reply: string;
        if (parsed?.kind === "command") {
            reply = await app.plugins.run(incident.id, parsed.name, {
                args: parsed.args,
                asker: "you",
            });
        } else if (parsed?.kind === "help") {
            reply = app.plugins.helpText(false);
        } else {
            reply = `"${typed}" is not a command. Free-form questions need a model, so they only work in the app.\n${app.plugins.helpText(false)}`;
        }
        for (const line of reply.split("\n")) console.log(`  ${line}`);
    }
    app.db.close();
}

main().then(
    () => process.exit(0),
    (error: unknown) => {
        console.error(error);
        process.exit(1);
    },
);
