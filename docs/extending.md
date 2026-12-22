# Extending Incident Scribe

Where to change the app to make it your own, in order of effort. Part of [Incident Scribe](../README.md).

| What you want                                   | Where                                             | Files you touch |
| ----------------------------------------------- | ------------------------------------------------- | --------------- |
| A new `@scribe` command, or react to the call   | A plugin                                          | 1 new + 1 line  |
| Another model provider                          | `LlmProvider`                                     | 4–5             |
| Start incidents from your paging or chat tool   | `BotLifecycle.createLiveIncident`                 | 1–2             |
| Another database                                | `IncidentStore`                                   | 1 new + wiring  |
| Another channel for updates (Teams, PagerDuty…) | `OutputTarget`, plus per-incident opt-in plumbing | 7+              |

## Plugins

Start here. The README's [Make it yours](../README.md#make-it-yours) section has the short version; this is the detail.

**Files:** [`src/server/plugins/plugin.ts`](../src/server/plugins/plugin.ts) is the whole API with comments. [`host.ts`](../src/server/plugins/host.ts) runs plugins. [`builtin.ts`](../src/server/plugins/builtin.ts) is the scribe's own `@scribe status` and `@scribe actions`, written with the same API. [`examples/`](../src/server/plugins/examples/) has a command (`runbook.ts`) and a reaction (`actionTracker.ts`). [`index.ts`](../src/server/plugins/index.ts) is the list of plugins that run.

**Writing one:**

1. Create a file in `src/server/plugins/` that exports `definePlugin({ name, description, commands?, on? })`.
2. Add it to the array in `src/server/plugins/index.ts`.
3. Run `npm run plugins` to see it against the simulated incident, or `npm run plugins -- <command> [args]` to run a command. Set `runInReplay: true` first if your plugin is safe to run on a fictional incident.
4. Unit-test it like `src/server/plugins/host.test.ts` does: a `PluginHost` over the in-memory test harness, with `recordUpdated(...)` or `run(...)` called directly.

**Commands.** A command name is one lowercase word. `"@scribe help"` is generated from every registered command's `help` text, and can't be replaced. A command without `args` only matches when typed alone, so `"@scribe status of the rollback?"` still reaches the model as a question; set `args: "<hours>"` (shown in help) to accept text after the name. `args` is whatever someone typed into the meeting chat: treat it as untrusted data. The reply is posted to everyone in the meeting (Google Meet bots can't message one person), capped at 1,500 characters. A command that throws, returns no text, or takes over 10 seconds gets `Sorry, "@scribe <name>" failed.` instead, and the error is logged with the plugin's name.

**Events.** Handlers run after the event is stored, so they never delay capture. `actionChanged`, `timelineEntryAdded` and `rootCauseChanged` come from the analyzer's batches: an action is reported when it is first recorded (`previous: null`) and whenever its owner, status or description changes. After a transcript is rebuilt from Recall's stored copy ([reliability](reliability.md)), every row gets a new ID; the host matches rebuilt rows to the old ones by their text, so an unchanged action is not reported twice. If the rebuild words an action differently, it is reported as new. Lines recovered that way don't trigger `utteranceAdded`.

**Simulated incidents.** Neither handlers nor commands run in the simulation unless the plugin sets `runInReplay: true`. A gated command answers `"@scribe <name>" isn't available in the simulation.` The simulation fakes Recall's events, the model and chat sends; it can't fake what your own code does. If a plugin creates tickets or pages people, leave `runInReplay` off, or check `ctx.mode === "live"` before the side effect.

**Failures and delivery.** A handler that throws or rejects is logged and skipped; other plugins and transcript capture continue. Plugins run in the server process with full access to the network and the machine, so only run code you trust. Delivery is best-effort: dispatch is in memory, and nothing records which handlers finished. After a crash or restart an event can be missed (the record was stored but the handler hadn't run) or repeated (a stored webhook is processed again at startup). Make external calls idempotent, for example keyed on the incident ID and action description. If you need a guarantee, the next step is a durable outbox per plugin, like `output_deliveries` does for Slack and Discord ([outputs](outputs.md)).

## Another model provider

Implement `LlmProvider` from [`src/server/llm/provider.ts`](../src/server/llm/provider.ts) (three methods: `analyze`, `writePostmortemNarrative`, `answerQuestion`) and return it from `createLlmProviders()` in [`src/server/llm/index.ts`](../src/server/llm/index.ts). [`anthropic.ts`](../src/server/llm/anthropic.ts) is the reference implementation; [`mock.ts`](../src/server/llm/mock.ts) is a minimal one. Model output is validated with zod and checked by [`guards.ts`](../src/server/incidents/guards.ts) whichever provider produced it.

The provider's name is a closed list in a few places, so widen it too: `LlmProvider["name"]`, `AnalysisModeSchema` in [`src/shared/domain.ts`](../src/shared/domain.ts), the `llm.mode` enum in [`src/shared/api.ts`](../src/shared/api.ts), and the header's analysis chip in [`src/web/components/NavBar.tsx`](../src/web/components/NavBar.tsx).

## Start incidents from elsewhere

The dashboard's **New incident** form calls `POST /api/incidents`, which calls `createLiveIncident()` in [`src/server/incidents/lifecycle.ts`](../src/server/incidents/lifecycle.ts). A PagerDuty webhook or a Slack slash command can call the same method with a title and meeting URL. Put that new route on the public listener only with its own authentication: the dashboard API is deliberately localhost-only and has none.

## Another database

The workflow depends only on `IncidentStore` in [`src/server/incidents/ports.ts`](../src/server/incidents/ports.ts). [`SqliteIncidentStore`](../src/server/store/incidentStore.ts) is the production implementation and [`MemoryIncidentStore`](../src/server/incidents/testing/memoryStore.ts) the test one. The webhook inbox, output deliveries and diagnostics have their own small stores in [`src/server/store/`](../src/server/store/).

## Another channel for updates

This is the most involved change, and worth knowing before you start. Slack and Discord share an `OutputTarget` interface ([`src/server/outputs/target.ts`](../src/server/outputs/target.ts), see `slack.ts` and `discord.ts`), but each incident's opt-in is stored per target, so a third target also touches:

- `createOutputTargets()` in [`src/server/outputs/service.ts`](../src/server/outputs/service.ts), and the target names it reports;
- `postToSlack` / `postToDiscord` and the `z.enum(["slack", "discord"])` target list in [`src/shared/api.ts`](../src/shared/api.ts);
- the incident's `outputs` field in [`src/shared/domain.ts`](../src/shared/domain.ts);
- how that field is stored in [`src/server/store/incidentStore.ts`](../src/server/store/incidentStore.ts) and [`schema.sql`](../src/server/store/schema.sql);
- the checkboxes on the New incident form in `src/web/`.

If you only need to notify a channel and don't need per-incident opt-in or delivery tracking, a plugin with `stateChanged` and `postmortemSaved` handlers is much less work. Moving the existing outputs onto plugins is the natural next generalization of this code.
