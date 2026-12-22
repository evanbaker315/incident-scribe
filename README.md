# Incident Scribe

A sample app that sends a [Recall.ai](https://www.recall.ai) meeting bot into an incident call and turns the live conversation into an evidence-backed incident record:

- a **timeline** of observations, hypotheses, decisions and mitigations, each linked to the transcript lines that support it,
- the **current situation**, with root cause kept as _unknown_ until someone actually confirms it,
- **action items** with owners only when someone was explicitly assigned,
- a **catch-up briefing** posted in meeting chat when someone joins late,
- answers to **`@scribe` questions** typed in meeting chat,
- a **postmortem draft** when the call ends.

![The incident workspace during the simulated incident: current situation, evidence-linked timeline and live transcript, with the cited transcript line highlighted](docs/workspace.png)

It runs locally. A **simulated incident** exercises the whole workflow with no credentials, so you can try it in two minutes.

> Tested on **Google Meet**. Recall supports other platforms, but they are untested with this app and behave differently (for example, chat recipients).

## Quickstart: simulated incident (no credentials)

Requires Node 22.12 or newer (`.nvmrc` pins 24).

```sh
nvm use
npm install
npm run dev
```

Open http://localhost:5173 and click **Run simulated incident**. A fictional payments-API outage plays out in under a minute: three responders talk, a timeline builds up, a late joiner gets a catch-up, and a postmortem draft appears when the call ends.

The simulation is clearly labeled and sends nothing anywhere (unless you opt in with `REPLAY_SEND_OUTPUTS=1`). It feeds Recall-shaped webhook payloads through the same normalization and ingest code as a live call, with a deterministic mock model and simulated time. See [Replay mode](docs/replay.md).

When the call ends, the postmortem draft is written from the same evidence-linked record ([example](docs/postmortem.png)).

## Why incident response

Incident calls are spontaneous, people come and go, and facts change minute to minute. The useful moment for a scribe is _during_ the call, not after it. Recall customers such as [Rootly](https://www.recall.ai/customers/rootly) and [incident.io](https://www.recall.ai/customers/incident-io) capture incident-call context with Recall. This repo is a small, readable starting point for a developer building that kind of feature into an incident-management or internal on-call tool.

## Make it yours

Add a feature in one file. A plugin can answer its own `@scribe` command in meeting chat, react to what happens in the call, or both.

```ts
// src/server/plugins/examples/runbook.ts
import { definePlugin } from "../plugin";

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
```

List it in [`src/server/plugins/index.ts`](src/server/plugins/index.ts):

```ts
export const plugins: Plugin[] = [builtinCommands, runbook, actionTracker];
```

Try it against the simulated incident, with no credentials and no meeting (about a second):

```sh
npm run plugins -- runbook
```

In a live call, type `@scribe runbook` in the meeting chat; `@scribe help` lists every command. The second example, [`actionTracker.ts`](src/server/plugins/examples/actionTracker.ts), reacts instead of answering: it logs a ticket whenever an action item gets an owner, including when someone takes it minutes after it was first said. Replace the log line with a call to your tracker.

| Event (`on: { ... }`)                  | When                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------- |
| `utteranceAdded`                       | A finalized transcript line arrives (sensitive: it is what people said) |
| `participantJoined`, `participantLeft` | Someone joins or leaves                                                 |
| `chatReceived`                         | Someone types in the meeting chat                                       |
| `stateChanged`                         | Capture state changes: recording, ended, failed                         |
| `actionChanged`                        | An action item is recorded (`previous` is null) or changes, e.g. owner  |
| `timelineEntryAdded`                   | A new observation, hypothesis, decision or mitigation                   |
| `rootCauseChanged`                     | The root cause moves, e.g. from unknown to suspected                    |
| `postmortemSaved`                      | A postmortem revision is saved                                          |

Every handler and command gets `ctx`: the `incident`, its `mode` (`"live"` or `"replay"`), `record()` (situation, timeline and actions), `say(text)` to post in the meeting, `log(message)`, and `now()` from the incident's clock. The full API, with comments, is [`src/server/plugins/plugin.ts`](src/server/plugins/plugin.ts).

- **Simulated incidents.** Plugins don't run in the simulation unless they set `runInReplay: true`. The simulation fakes Recall's events, the model and chat sends; it can't fake what your own code does. A plugin that calls Jira or PagerDuty should leave it off, or check `ctx.mode === "live"`.
- **Failures and delivery.** Handlers run after the event is stored and never delay capture. One that throws is logged and skipped. A command that fails or takes over 10 seconds gets a short error reply in chat. Delivery is best-effort: after a crash or restart, an event can be missed or repeated, so make external calls idempotent.

Other ways to extend the app (another model provider, starting incidents from your paging tool, another store or output channel) are in [docs/extending.md](docs/extending.md).

## Building something else with Recall?

The Recall integration and the meeting-level plugin events aren't incident-specific, so they can start other meeting apps too.

| If you're building…              | Start with                                                                                   |
| -------------------------------- | -------------------------------------------------------------------------------------------- |
| A real-time transcription app    | `utteranceAdded` in [`plugin.ts`](src/server/plugins/plugin.ts)                              |
| An attendance tracker            | `participantJoined` and `participantLeft` ([example](docs/extending.md#not-an-incident-app)) |
| An interactive meeting assistant | `chatReceived` and your own `@scribe` commands                                               |
| A different bot configuration    | `buildCreateBotRequest()` in [`client.ts`](src/server/recall/client.ts)                      |
| Support for another Recall event | [Extending the Recall integration](docs/extending.md#extending-the-recall-integration)       |

The Recall API client, webhook verification, payload schemas and normalization are in [`src/server/recall/`](src/server/recall/). The incident workflow is in [`src/server/incidents/`](src/server/incidents/).

## What Recall does and what this app does

| Recall.ai                                                                                                                              | This app                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Joins the meeting as a bot ([Create Bot](https://docs.recall.ai/reference/bot_create))                                                 | Starts a bot on demand when you open an incident                                            |
| Real-time, speaker-attributed transcription ([`recallai_streaming`, low-latency](https://docs.recall.ai/docs/recallai-transcription))  | Stores finalized utterances and links timeline entries, actions and root cause back to them |
| Participant join/leave and chat events ([real-time webhooks](https://docs.recall.ai/docs/real-time-webhook-endpoints))                 | Detects late joiners and `@scribe` questions                                                |
| Bot lifecycle events ([status webhooks](https://docs.recall.ai/docs/bot-status-change-events))                                         | Shows capture status and finalizes the postmortem                                           |
| Sends chat messages into the meeting ([Send Chat Message](https://docs.recall.ai/reference/bot_send_chat_message_create))              | Writes the catch-up and answers                                                             |
| Signs every webhook ([verification](https://docs.recall.ai/docs/authenticating-requests-from-recallai))                                | Verifies signatures before trusting anything                                                |
| Stores the recording for 24 hours, or nothing with zero data retention ([retention](https://docs.recall.ai/docs/storage-and-playback)) | Keeps its own copy of the transcript in local SQLite; can delete Recall's copy early        |

Incident analysis (turning transcript into structured incident data) happens in this app, with the Anthropic API.

## Architecture

```
 Google Meet call
      │  Recall bot joins as a participant
      ▼
 Recall.ai
      │  real-time webhooks: transcript.data (+ partial_data), participant join/leave, chat_message
      │  status webhooks:    bot.joining_call … bot.call_ended, bot.done, transcript.done
      ▼
 tunnel ──▶ webhook listener :4000      only /webhooks/recall/* is exposed
              1. verify the signature on the raw body
              2. store the raw event as "pending" (dedupe on webhook-id)
              3. return 200
              4. normalize and ingest, then mark "processed"
                     │
                     ▼
               SQLite (data/incident-scribe.db)
                     │
      ┌──────────────┼───────────────┬──────────────────┬───────────────┐
      ▼              ▼               ▼                  ▼               ▼
  analyzer       catch-up        @scribe            finalizer        plugins
 (model, in     (late joiners)   (chat commands     (postmortem when (your code:
  batches)                        and questions)     the call ends)   commands and
      │              │               │                  │             reactions)
      ▼              └───── Recall Send Chat ◀──────────┴───────────────┘
  Anthropic API
                     │
                     ▼
  local API + Server-Sent Events :4001 (127.0.0.1 only) ──▶ dashboard
```

The webhook listener and the dashboard API are separate listeners on purpose. Only port 4000 is forwarded by the tunnel; the dashboard and the "start a bot" API have no authentication and stay on localhost. Binding to localhost alone doesn't stop a web page in your browser from calling it, so the API also rejects requests whose `Host` isn't localhost (DNS rebinding), writes that aren't `application/json`, and writes from a non-local `Origin`.

### Follow one event through the code

| Step                                                        | File                                                                                                                                                           |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Create a bot with real-time endpoints                    | [`src/server/incidents/lifecycle.ts`](src/server/incidents/lifecycle.ts), [`src/server/recall/client.ts`](src/server/recall/client.ts)                         |
| 2. Receive a webhook, verify it, store it, return 200       | [`src/server/recall/webhooks.ts`](src/server/recall/webhooks.ts), [`src/server/recall/verify.ts`](src/server/recall/verify.ts)                                 |
| 3. Translate Recall's payload into app events               | [`src/server/recall/normalize.ts`](src/server/recall/normalize.ts)                                                                                             |
| 4. Store the utterance, participant or status               | [`src/server/incidents/ingest.ts`](src/server/incidents/ingest.ts)                                                                                             |
| 5. Analyze new utterances in batches                        | [`src/server/incidents/analyzer.ts`](src/server/incidents/analyzer.ts), [`src/server/llm/`](src/server/llm/)                                                   |
| 6. Check the model's claims against the transcript          | [`src/server/incidents/guards.ts`](src/server/incidents/guards.ts)                                                                                             |
| 7. Push the change to the dashboard                         | [`src/server/http/sse.ts`](src/server/http/sse.ts), [`src/web/data/useIncident.ts`](src/web/data/useIncident.ts)                                               |
| 8. Brief a late joiner in meeting chat                      | [`src/server/incidents/catchup.ts`](src/server/incidents/catchup.ts)                                                                                           |
| 9. Write the postmortem when the call ends                  | [`src/server/incidents/finalize.ts`](src/server/incidents/finalize.ts), [`src/server/incidents/postmortem.ts`](src/server/incidents/postmortem.ts)             |
| 10. Optionally mirror updates to Slack or Discord           | [`src/server/outputs/service.ts`](src/server/outputs/service.ts)                                                                                               |
| 11. Fill in lines lost live from Recall's stored transcript | [`src/server/incidents/reconcile.ts`](src/server/incidents/reconcile.ts), [`src/server/incidents/transcriptMatch.ts`](src/server/incidents/transcriptMatch.ts) |
| 12. Run your plugins: commands and reactions to the call    | [`src/server/plugins/index.ts`](src/server/plugins/index.ts), [`src/server/plugins/host.ts`](src/server/plugins/host.ts)                                       |

[`src/server/incidents/ports.ts`](src/server/incidents/ports.ts) describes the interfaces between these steps.

## Live mode on Google Meet

### 1. Recall.ai

In your Recall dashboard (use your workspace's region, e.g. `https://us-west-2.recall.ai/dashboard`):

1. **Developers → API Keys → Create API Key.**
2. **Developers → API Keys → Create Workspace Secret.** Recall only signs webhooks after this secret exists; without it every webhook is rejected.
3. **Webhooks → Add Endpoint** at `https://<your-tunnel-domain>/webhooks/recall/status`, subscribed to at least: `bot.joining_call`, `bot.in_waiting_room`, `bot.in_call_not_recording`, `bot.recording_permission_allowed`, `bot.recording_permission_denied`, `bot.in_call_recording`, `bot.call_ended`, `bot.done`, `bot.fatal`, `transcript.done`, `transcript.failed`, `recording.failed`. `transcript.done` starts the [recovery of lines lost live](docs/reliability.md). (Real-time events don't need dashboard setup; the app requests them per bot.)

### 2. A public HTTPS tunnel

Recall needs to reach your webhook listener. With [ngrok](https://ngrok.com) and a free static domain:

```sh
ngrok http 4000 --url https://<your-static-domain>
```

A static domain matters: the status-webhook endpoint in the dashboard points at it, so a URL that changes on every restart breaks lifecycle events.

### 3. Configure

```sh
cp .env.example .env
```

| Variable                                   | Value                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| `RECALL_REGION`                            | Your workspace region, e.g. `us-west-2`                                   |
| `RECALL_API_KEY`                           | From step 1                                                               |
| `RECALL_WEBHOOK_SECRET`                    | The workspace secret, starts with `whsec_`                                |
| `PUBLIC_URL`                               | `https://<your-static-domain>` (no trailing slash)                        |
| `ANTHROPIC_API_KEY`                        | For incident analysis. Without it, live calls run in transcript-only mode |
| `LLM_MODEL`                                | Default `claude-haiku-5-5`                                                |
| `LLM_MODEL_POSTMORTEM`                     | Optional. A different model for the postmortem only (see below)           |
| `SLACK_WEBHOOK_URL`, `DISCORD_WEBHOOK_URL` | Optional. See [docs/outputs.md](docs/outputs.md)                          |

**Choosing the postmortem model.** Haiku is the default for everything, including the postmortem. Only two short narrative sections of the postmortem come from a model; the timeline, actions and open questions are rendered from the stored record. On three stored incidents, Sonnet's narratives were of similar quality and took about 2.5 s at about $0.006 each, against about 1.7 s and $0.0003 for Haiku. To try it anyway, set `LLM_MODEL_POSTMORTEM=claude-sonnet-5-5`.

### 4. Run a call

1. `npm run dev`, then open http://localhost:5173.
2. Start a Google Meet you host, and paste its link into **New incident**.
3. **Admit "Incident Scribe"** when Meet asks. Anonymous bots wait in the lobby until a host lets them in.
4. The bot posts a pinned notice that the call is transcribed and analyzed by AI. Make sure everyone on the call agrees to that.
5. Talk through the incident. Transcript lines appear within a few seconds; the timeline updates in short batches.
6. Have someone join late: a catch-up appears in meeting chat a few seconds later. Try `@scribe status` in chat.
7. Click **Stop capture** (or end the meeting). The postmortem draft is written once the last events have arrived and been analyzed.

### Testing a live call on your own

You need speech in the meeting, and a second person to test the late-joiner catch-up. `scripts/speaker-bot.ts` stands in for both: it sends an extra Recall bot that speaks scripted lines with text-to-speech (macOS `say` and ffmpeg; uses the [Output Audio](https://docs.recall.ai/docs/output-audio-in-meetings) endpoint).

```sh
npm run speaker -- https://meet.google.com/abc-defg-hij "Jordan Lee" \
  "We're seeing checkout errors since ten forty." \
  "One theory is the new retry logic, but we have not confirmed that." \
  "Let's roll back to the previous version. I will start the rollback now."
# a minute later, in another terminal: the late joiner
npm run speaker -- https://meet.google.com/abc-defg-hij "Alex Kim" "Hi, this is Alex." "@pause 20" "The error rate is back to normal."
```

Admit each speaker bot from the Meet lobby. Speaker bots are billed like any other bot and store nothing (`retention: null`).

Optional Slack and Discord updates: see [docs/outputs.md](docs/outputs.md).

## Design decisions

- **Evidence over trust.** Every timeline entry, action and root-cause statement cites transcript lines, and consequential claims carry a verbatim quote. Click an entry to see its source lines highlighted.
- **Safeguards, not guarantees.** Model output is validated with a schema, then checked in code: claims must cite real utterances, quotes must appear in the cited utterance, "confirmed" root causes are downgraded when the quote hedges ("might", "not confirmed"), and owners require explicit assignment language. These reduce and expose hallucinations; they cannot prove a claim is true. The postmortem is a draft for human review.
- **Unknown is a valid answer.** Root cause, impact and owners stay empty until the call establishes them. A call ending is never treated as the incident being resolved.
- **Acknowledge fast, process after.** Webhooks are verified, stored and acknowledged before any model call, because Recall delivers real-time events one at a time and a slow handler delays every event behind it.
- **Idempotent everywhere.** Recall retries; `webhook-id` deduplicates deliveries, and bot creation sends an `Idempotency-Key` so a retried request can't put two bots in one call.
- **Catch-up without a model call.** The briefing is rendered from the record the analyzer already keeps, so it arrives seconds after the join.
- **Simulated time.** Every time-based rule goes through a scheduler, so replay is deterministic at any speed.

## Known limitations

- Tested on Google Meet only. Other platforms Recall supports are untested here and behave differently (for example, chat recipients).
- Low-latency transcription can drop decimal points: "3.8" can arrive as "38". This shows up in version numbers.
- Safeguards check the consequential fields (timeline claims, actions, root cause) against the transcript. Free-text summaries and the wording of the catch-up briefing are not quote-checked. The postmortem is a draft for human review.
- A meeting chat message can only be shown as "accepted by Recall", never confirmed as seen.
- A guest who rejoins with a new participant ID can't be recognized and is treated as new.
- It runs as one process with a local SQLite file. It is not built for horizontal scale.

## Troubleshooting

| Symptom                                                                     | Likely cause                                                                                                                                                                                          |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bot stays in "waiting for admission"                                        | Nobody admitted it. On Meet, only the host (or someone in the host's organization) sees the prompt.                                                                                                   |
| Bot fails with `google_meet_bot_blocked` or `google_meet_knocking_disabled` | The meeting doesn't allow guests to ask to join. Check Meet's host controls.                                                                                                                          |
| Every webhook gets 401                                                      | `RECALL_WEBHOOK_SECRET` is wrong, or no workspace secret has been created yet (no signature headers are sent until one exists).                                                                       |
| No transcript, but status updates arrive                                    | Real-time endpoint URL unreachable: check that `PUBLIC_URL` matches the running tunnel.                                                                                                               |
| Status stuck on "requesting a bot"                                          | Recall's on-demand bot pool was empty (HTTP 507). The app retries using `Retry-After`.                                                                                                                |
| Transcript arrives minutes late                                             | `recallai_streaming` was set to `prioritize_accuracy` (the default). This app uses `prioritize_low_latency`.                                                                                          |
| "Transcript-only mode" banner                                               | `ANTHROPIC_API_KEY` is missing or the startup check failed. Transcript capture still works.                                                                                                           |
| Catch-up never sent                                                         | It needs a summary and at least two timeline entries first, it skips people who were in the call when recording started or earlier in the call (a rejoin), and it waits 45 seconds between briefings. |

## More documentation

- [Replay mode](docs/replay.md): how the simulated incident is built and fed through the same code as a live call.
- [Platform notes](docs/platform-notes.md): Google Meet behavior verified with this app (chat, joins, rejoins).
- [Slack and Discord](docs/outputs.md): optional channel updates, mention defusing and delivery guarantees.
- [Dashboard features](docs/dashboard-features.md): live captions, the Diagnostics tab and editing the postmortem.
- [Privacy and data](docs/privacy-and-retention.md): what Recall, this app and the Anthropic API store, and zero data retention.
- [Reliability](docs/reliability.md): recovering transcript lines lost live from Recall's stored transcript.
- [Extending](docs/extending.md): plugins in more depth, and the other extension points.

## Development

```sh
npm test           # unit and integration tests
npm run plugins    # run your plugins against the simulated incident
npm run typecheck
npm run lint
npm run build
```

Project conventions for contributors and coding agents are in [CLAUDE.md](./CLAUDE.md).

## License

MIT
