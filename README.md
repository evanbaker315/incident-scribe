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

## Why incident response

Incident calls are spontaneous, people come and go, and facts change minute to minute. The useful moment for a scribe is _during_ the call, not after it. Recall customers such as [Rootly](https://www.recall.ai/customers/rootly) and [incident.io](https://www.recall.ai/customers/incident-io) capture incident-call context with Recall. This repo is a small, readable starting point for a developer building that kind of feature into an incident-management or internal on-call tool.

## Quickstart: simulated incident (no credentials)

Requires Node 22.12 or newer (`.nvmrc` pins 24).

```sh
nvm use
npm install
npm run dev
```

Open http://localhost:5173 and click **Run simulated incident**. A fictional payments-API outage plays out in under a minute: three responders talk, a timeline builds up, a late joiner gets a catch-up, and a postmortem draft appears when the call ends.

The simulation is clearly labeled and sends nothing anywhere (unless you opt in with `REPLAY_SEND_OUTPUTS=1`). It feeds Recall-shaped webhook payloads through the same normalization and ingest code as a live call, with a deterministic mock model and simulated time. See [Replay mode](#replay-mode).

When the call ends, the postmortem draft is written from the same evidence-linked record ([example](docs/postmortem.png)).

## What Recall does and what this app does

| Recall.ai                                                                                                                              | This app                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Joins the meeting as a bot ([Create Bot](https://docs.recall.ai/reference/bot_create))                                                 | Starts a bot on demand when you open an incident                                     |
| Real-time, speaker-attributed transcription ([`recallai_streaming`, low-latency](https://docs.recall.ai/docs/recallai-transcription))  | Stores finalized utterances and links every generated claim back to them             |
| Participant join/leave and chat events ([real-time webhooks](https://docs.recall.ai/docs/real-time-webhook-endpoints))                 | Detects late joiners and `@scribe` questions                                         |
| Bot lifecycle events ([status webhooks](https://docs.recall.ai/docs/bot-status-change-events))                                         | Shows capture status and finalizes the postmortem                                    |
| Sends chat messages into the meeting ([Send Chat Message](https://docs.recall.ai/reference/bot_send_chat_message_create))              | Writes the catch-up and answers                                                      |
| Signs every webhook ([verification](https://docs.recall.ai/docs/authenticating-requests-from-recallai))                                | Verifies signatures before trusting anything                                         |
| Stores the recording for 24 hours, or nothing with zero data retention ([retention](https://docs.recall.ai/docs/storage-and-playback)) | Keeps its own copy of the transcript in local SQLite; can delete Recall's copy early |

Incident analysis (turning transcript into structured incident data) happens in this app, with the Anthropic API.

## Architecture

```
 Google Meet call
      │  Recall bot joins as a participant
      ▼
 Recall.ai
      │  real-time webhooks: transcript.data (+ partial_data), participant join/leave, chat_message
      │  status webhooks:    bot.joining_call … bot.call_ended, bot.done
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
      ┌──────────────┼───────────────┬──────────────────┐
      ▼              ▼               ▼                  ▼
  analyzer       catch-up        @scribe            finalizer
 (model, in     (late joiners)   (chat questions)   (postmortem when
  batches)                                           the call ends)
      │              │               │                  │
      ▼              └───── Recall Send Chat ◀──────────┘
  Anthropic API
                     │
                     ▼
  local API + Server-Sent Events :4001 (127.0.0.1 only) ──▶ dashboard
```

The webhook listener and the dashboard API are separate listeners on purpose. Only port 4000 is forwarded by the tunnel; the dashboard and the "start a bot" API have no authentication and stay on localhost. Binding to localhost alone doesn't stop a web page in your browser from calling it, so the API also rejects requests whose `Host` isn't localhost (DNS rebinding), writes that aren't `application/json`, and writes from a non-local `Origin`.

### Follow one event through the code

| Step                                                        | File                                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 1. Create a bot with real-time endpoints                    | `src/server/incidents/lifecycle.ts`, `src/server/recall/client.ts`             |
| 2. Receive a webhook, verify it, store it, return 200       | `src/server/recall/webhooks.ts`, `src/server/recall/verify.ts`                 |
| 3. Translate Recall's payload into app events               | `src/server/recall/normalize.ts`                                               |
| 4. Store the utterance, participant or status               | `src/server/incidents/ingest.ts`                                               |
| 5. Analyze new utterances in batches                        | `src/server/incidents/analyzer.ts`, `src/server/llm/`                          |
| 6. Check the model's claims against the transcript          | `src/server/incidents/guards.ts`                                               |
| 7. Push the change to the dashboard                         | `src/server/http/sse.ts`, `src/web/data/useIncident.ts`                        |
| 8. Brief a late joiner in meeting chat                      | `src/server/incidents/catchup.ts`                                              |
| 9. Write the postmortem when the call ends                  | `src/server/incidents/finalize.ts`, `src/server/incidents/postmortem.ts`       |
| 10. Optionally mirror updates to Slack or Discord           | `src/server/outputs/service.ts`                                                |
| 11. Fill in lines lost live from Recall's stored transcript | `src/server/incidents/reconcile.ts`, `src/server/incidents/transcriptMatch.ts` |

`src/server/incidents/ports.ts` describes the interfaces between these steps.

### Live captions

The bot also subscribes to `transcript.partial_data`: Recall's in-progress guess at what someone is saying, revised several times a second until the final `transcript.data` arrives. These take a shortcut at step 2. They are verified like every webhook, but not stored (a retry is dropped by an in-memory list of recent `webhook-id`s), and at step 4 `ingest.ts` hands them to `src/server/incidents/captions.ts` instead of the store. That module publishes `caption` and `caption_clear` stream events and nothing else, so partials never reach the transcript, the analyzer or a snapshot. A caption is keyed by speaker and first-word start time; a late partial for text that is already final is ignored, a final clears only the caption it replaces, and a caption with no update for 8 seconds is cleared on the incident's clock. Replay emits the same partials word by word. The dashboard shows captions greyed and italic below the transcript, redraws each one at most once per animation frame (`src/web/data/captionFrames.ts`), and drops them all when the stream disconnects, capture ends or you open another incident.

### Diagnostics: watch one event go through

The **Diagnostics** tab on each incident (and the global `/diagnostics` page) shows the same journey for a real webhook, built from what the app stored along the way (`src/server/diagnostics/diagnostics.ts`):

```
transcript.data   msg_3NnT…   19:38:48
  ✓ Signature verified      /webhooks/recall/realtime
  ✓ Stored                  pending → processed, 1 attempt
  ✓ Normalized              finalized utterance, J.L.
  ✓ Added as U14            speech end → received: 1.1 s
  ✓ Analyzed in batch #5    live, revision 5, claude-haiku-5-5, 2.9 s
  ✓ Cited by timeline T6, action A3
```

It also lists every model call (purpose, model, latency, tokens, outcome; never the prompt), the speech-to-webhook latency (p50/p95), Recall's bot status history, signatures rejected per route, unmatched events, and the Create Bot request as a curl command with `$RECALL_API_KEY`, `$MEETING_URL` and `$PUBLIC_URL` placeholders.

It is safe to screen-share by default: names become initials, transcript and chat text become word counts, meeting URLs keep only the host, the tunnel host is masked, pre-signed download URLs are removed, every `metadata` value except `incident_id` is removed (other apps' bots show up as unmatched events) and e-mail addresses are removed from every string (`src/server/recall/redact.ts`). Free text under a field the rules do not know is otherwise shown as is. **Reveal raw payload** shows one event's original body, only to a request from this machine (`?reveal=1`).

### Editing the postmortem

Step 9 writes drafts; a person can then edit one. Every save is a new revision, and the history keeps both kinds (`source: "generated"` or `"edited"`).

- **Saving an edit** (`PUT /api/incidents/:id/postmortem`, `src/server/http/postmortems.ts`) names the revision it started from. If a newer revision was saved meanwhile, the API answers 409 and the dashboard offers a reload, so nobody silently overwrites someone else's work.
- **A model never displaces an edit** (`src/server/incidents/finalize.ts`). Every draft, whether from the finalizer, late transcript or Regenerate, runs in one per-incident queue and records the revision it started from. Automatic drafts skip an edited postmortem and mark it "Newer call data is available" instead. If an edit lands while a draft is being written, the store's transactional check (`savePostmortemUnlessEdited`) discards the draft.
- **"Regenerate as a new draft"** is the explicit way back: it writes a generated revision on top, and the edit stays in the history.

## Live mode on Google Meet

### 1. Recall.ai

In your Recall dashboard (use your workspace's region, e.g. `https://us-west-2.recall.ai/dashboard`):

1. **Developers → API Keys → Create API Key.**
2. **Developers → API Keys → Create Workspace Secret.** Recall only signs webhooks after this secret exists; without it every webhook is rejected.
3. **Webhooks → Add Endpoint** at `https://<your-tunnel-domain>/webhooks/recall/status`, subscribed to at least: `bot.joining_call`, `bot.in_waiting_room`, `bot.in_call_not_recording`, `bot.recording_permission_allowed`, `bot.recording_permission_denied`, `bot.in_call_recording`, `bot.call_ended`, `bot.done`, `bot.fatal`, `transcript.failed`, `recording.failed`. (Real-time events don't need dashboard setup; the app requests them per bot.)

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
| `SLACK_WEBHOOK_URL`, `DISCORD_WEBHOOK_URL` | Optional. See [Slack and Discord](#slack-and-discord-optional)            |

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

### Slack and Discord (optional)

Set `SLACK_WEBHOOK_URL` (a Slack [incoming webhook](https://api.slack.com/messaging/webhooks)) and/or `DISCORD_WEBHOOK_URL` (a Discord channel webhook), plus optional `SLACK_LABEL` / `DISCORD_LABEL` such as `"#incidents-test"` (quoted: in `.env` an unquoted `#` starts a comment). **New incident** then offers two checkboxes, both unchecked: each incident opts in separately. For an incident that opted in, `src/server/outputs/service.ts` listens to the same workflow hooks as the other modules and posts:

1. **Recording started** (`stateChanged` to `recording`).
2. **Each catch-up** Recall accepted for meeting chat (`catchupSent`). A failed chat send is never mirrored.
3. **The postmortem draft, once**: the first complete, model-generated revision (`postmortemSaved`). Regenerations and edits are not reposted; **Post postmortem again** does that on request.

Meeting text is untrusted, so mentions are defused before posting: Slack text is escaped (`&`, `<`, `>`), `@here` / `@channel` / `@everyone` are broken with a zero-width space, and the request sets `parse: "none"`; Discord gets `allowed_mentions: {parse: []}`, the same `@everyone` / `@here` treatment, and every `[`, `]` and `\` backslash-escaped so no masked Markdown link can form. Text is trimmed to each platform's limits.

**Delivery is best-effort, not exactly-once.** Each decision to post is stored in `output_deliveries` under a unique key (`{incidentId}:{target}:{event}:{sourceId}`), so a repeated app event (a retried webhook, a regenerated report) never sends twice. A 429 or 5xx is retried up to three times, honoring `Retry-After`. But if the request went out and no response came back, the app can't know whether it was posted: the delivery is marked **ambiguous**, is not retried automatically, and can be sent again by hand (which may duplicate it). Failures and ambiguous deliveries also appear in the incident's activity.

The webhook URLs are secrets: anyone holding one can post to the channel. They are never logged, never returned by the API (`/api/health` reports only whether each target is configured and its label), and error text from Slack or Discord is scrubbed of them.

## Design decisions

- **Evidence over trust.** Every timeline entry, action and root-cause statement cites transcript lines, and consequential claims carry a verbatim quote. Click an entry to see its source lines highlighted.
- **Safeguards, not guarantees.** Model output is validated with a schema, then checked in code: claims must cite real utterances, quotes must appear in the cited utterance, "confirmed" root causes are downgraded when the quote hedges ("might", "not confirmed"), and owners require explicit assignment language. These reduce and expose hallucinations; they cannot prove a claim is true. The postmortem is a draft for human review.
- **Unknown is a valid answer.** Root cause, impact and owners stay empty until the call establishes them. A call ending is never treated as the incident being resolved.
- **Acknowledge fast, process after.** Webhooks are verified, stored and acknowledged before any model call, because Recall delivers real-time events one at a time and a slow handler delays every event behind it.
- **Idempotent everywhere.** Recall retries; `webhook-id` deduplicates deliveries, and bot creation sends an `Idempotency-Key` so a retried request can't put two bots in one call.
- **Catch-up without a model call.** The briefing is rendered from the record the analyzer already keeps, so it arrives seconds after the join.
- **Simulated time.** Every time-based rule goes through a scheduler, so replay is deterministic at any speed.

## Platform notes (verified on Google Meet)

- Bots can only send chat to **everyone**. A direct message returns `400 cannot_direct_message_non_zoom_participant`, so catch-ups are public and labeled that way.
- The bot's own chat messages are not echoed back as events, so a sent message can be shown as "accepted by Recall" but not confirmed as seen.
- Incoming chat messages arrive as `participant_events.chat_message`.
- People already in the call get a `participant_events.join` when recording starts; the catch-up ignores that initial roster.
- On rejoin, Meet sometimes keeps a participant's ID and sometimes issues a new one. Signed-in users also carry a stable `static_participant_id`. Someone who was already in the call (the same ID returning, or the same static ID) is not briefed again when they rejoin: they heard the call before, and a public briefing would be noise for everyone else (`recordJoin` in `incidentStore.ts`, `decideCatchup` in `catchup.ts`). This works across restarts, because it is decided from stored participants. A guest who rejoins with a new ID can't be recognized and is treated as new; only the 45-second cooldown between briefings holds back a repeat.
- With `video_mixed_mp4: null` the recording keeps only the transcript, participant events and meeting metadata.

## Replay mode

`src/server/replay/scenario.ts` is a readable script of a fictional incident. It is turned into webhook payloads with the same shape Recall sends, and fed through `normalize` and `ingest`, the same code a live webhook goes through after verification. The simulation uses:

- a virtual clock, so batching, catch-up timing and finalization behave as they would in a real call;
- a deterministic mock model (`src/server/llm/mock.ts`);
- a chat sender that records messages as "simulated" instead of sending them.

Replay posts nothing to Slack or Discord, even when they are configured, unless you set `REPLAY_SEND_OUTPUTS=1`. Then every configured target gets the simulation's updates, each prefixed "[Simulated]".

Signature verification is not part of the replay path; it has its own tests.

## Privacy and data

- **Recall** stores the recording media for 24 hours (`retention: {type: "timed", hours: 24}`), with video turned off. "Delete Recall media now" on a finished incident deletes it sooner ([Delete Bot Media](https://docs.recall.ai/reference/bot_delete_media_create)).
- **This app** stores transcripts in `data/incident-scribe.db`. Delete an incident from the dashboard, or delete the file.
- **Raw webhook bodies** are kept only for debugging. At startup and every hour, `src/server/store/payloadExpiry.ts` replaces them with `{"expired": true}`: after 24 hours for unmatched events (other bots in your Recall workspace) and 7 days for processed and failed ones, configurable with `EXPIRE_UNMATCHED_PAYLOADS_AFTER_HOURS` and `EXPIRE_PROCESSED_PAYLOADS_AFTER_HOURS` (the second covers failed events too). Pending events keep their bodies until they are processed, because startup recovery replays them from the stored body. Rows are never deleted, so a late retry is still recognized by its `webhook-id`.
- **The Anthropic API** receives transcript excerpts and the incident record for analysis.

### Zero data retention

Tick **Zero data retention on Recall** when you open an incident. The app then sends `recording_config.retention: null` (leaving the field out would apply Recall's default, which keeps media forever), stores the choice on the incident (`incidents.retention`, `"none"`), and shows a ZDR pill. Recall supports ZDR with `recallai_streaming` only in `prioritize_low_latency` mode with `language_code: "en"`, which is what this app uses.

What it covers, per [Zero Data Retention](https://docs.recall.ai/docs/zero-data-retention) and [Storage and Data Retention](https://docs.recall.ai/docs/storage-and-playback):

- ZDR stops Recall from storing **recording media**: audio, video, the transcript, participant events and speaker timelines.
- It does not cover API and request metadata (resource IDs, statuses, request information), the bot's custom metadata (this app's incident ID) or the bot's meeting URL. Those follow Recall's separate retention.
- Nothing can be recovered after the fact. Whatever the app does not receive and store while the call runs is gone: Recall has no stored transcript to fetch afterwards, so transcript reconciliation (below) is never attempted for a ZDR incident.
- This app still stores the transcript locally and sends incident text to Anthropic. ZDR is about Recall's copy only.

Code: `buildCreateBotRequest()` in `src/server/recall/client.ts`; media deletion in `src/server/incidents/retention.ts`.

Use fictional incidents and get consent from everyone on a test call.

## Transcript reconciliation

Recall retries a webhook a limited number of times. If the app's listener is down for longer than that, a finalized utterance can be lost from the live transcript. For retained (24-hour) incidents, the app fills such gaps after the call from Recall's stored transcript:

1. `transcript.done` arrives (about two seconds after `bot.call_ended`). Normalize keeps its transcript, recording and bot IDs; ingest passes them on through the `transcriptDone` hook.
2. The reconciliation job is registered as running for the incident. It calls [Retrieve Transcript](https://docs.recall.ai/reference/transcript_retrieve), then fetches the pre-signed `data.download_url` with a plain GET (no `Authorization` header; the URL carries its own) and parses the [transcript JSON](https://docs.recall.ai/docs/download-schemas#json-transcript-download-url).
3. The comparison is word by word (`transcriptMatch.ts`), because Recall's stored transcript merges a speaker's consecutive turns into one segment, even across pauses of a minute or more. A stored word counts as captured when a live utterance from the same speaker spans its midpoint (within 0.75 seconds). Consecutive uncovered words from one speaker, split at pauses of 1.5 seconds or more, form a run; a run of three or more words is a missing line. Shorter runs, and runs that overlap a live line from the same speaker, are skipped and counted as possible duplicates. Two lines' wording never counts as the same when it differs in negation, in any number, or in a word such as _confirmed_, _ruled_, _healthy_, _up_, _down_, _failed_ or _succeeded_. A missed recovery is preferred to a duplicated claim.
4. Missing lines are inserted with `source: "recovered"` and new IDs. Existing utterance IDs never change, so every citation stays valid.
5. If anything was recovered, the record is rebuilt (`Analyzer.rebuildAfter`): live analysis pauses and the batch in flight finishes, then the whole transcript is analyzed again in the order it was spoken, with the normal model and guards. A recovered line is analyzed where it was said, before any later correction, so a claim the call went on to disprove cannot come back. The rebuilt record replaces the old one only if the transcript and analysis revision did not change meanwhile (otherwise it retries once). The old entries are kept as history, superseded by the rebuild. A live batch that started before the rebuild is discarded rather than committed.
6. `reconciliationFinished` fires with a summary: captured live N utterances, stored transcript W words in M speech runs, recovered K. The app cannot list webhooks it never received, so recovery is shown as this comparison.

The finalizer waits for a running reconciliation before writing the postmortem (within its 90-second limit), so the first report normally includes recovered lines. If reconciliation finishes after a report exists (ending, finalizing or completed), the finalizer writes exactly one new revision, through the same queue as every automatic draft, so a person's edit is never replaced (it is kept and flagged as having newer call data). Replay and zero-data-retention incidents are never reconciled. `GET /api/incidents/:id/reconciliation` returns the last summary.

Recall's real-time retries and its stored transcript arrive independently, so a line can be recovered and then still arrive live. Two checks keep it from being stored twice: just before inserting, reconciliation skips any missing line that has meanwhile arrived live, and after reconciliation, ingest drops a live line that overlaps a recovered line from the same speaker in time (`recoveredCopyOf` in `transcriptMatch.ts`), keeping the recovered one, since citations may already point at it. Either case is noted in the incident's activity or counted as a possible duplicate.

The running job's transcript ID is saved with its summary. If the app restarts while reconciliation is running, startup runs it again from that ID (a repeat inserts nothing twice), before the finalizer restarts.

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

## Extending it

- **Another model provider:** implement `LlmProvider` in `src/server/llm/provider.ts` and return it from `src/server/llm/index.ts`.
- **Another trigger:** start incidents from PagerDuty or Slack by calling the same function the "New incident" form uses (`lifecycle.ts`).
- **Another output:** implement `OutputTarget` in `src/server/outputs/target.ts` (see `slack.ts` and `discord.ts`) and add it in `createOutputTargets()`.
- **Another store:** `IncidentStore` in `ports.ts` is the only interface the workflow depends on.

## Development

```sh
npm test           # unit and integration tests
npm run typecheck
npm run lint
npm run build
```

Project conventions for contributors and coding agents are in [CLAUDE.md](./CLAUDE.md).

## License

MIT
