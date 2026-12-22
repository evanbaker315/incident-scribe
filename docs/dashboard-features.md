# Dashboard features

Live captions, the Diagnostics tab and postmortem editing; step numbers refer to [Follow one event through the code](../README.md#follow-one-event-through-the-code). Part of [Incident Scribe](../README.md).

## Live captions

The bot also subscribes to `transcript.partial_data`: Recall's in-progress guess at what someone is saying, revised several times a second until the final `transcript.data` arrives. These take a shortcut at step 2. They are verified like every webhook, but not stored (a retry is dropped by an in-memory list of recent `webhook-id`s), and at step 4 `ingest.ts` hands them to `src/server/incidents/captions.ts` instead of the store. That module publishes `caption` and `caption_clear` stream events and nothing else, so partials never reach the transcript, the analyzer or a snapshot. A caption is keyed by speaker and first-word start time; a late partial for text that is already final is ignored, a final clears only the caption it replaces, and a caption with no update for 8 seconds is cleared on the incident's clock. Replay emits the same partials word by word. The dashboard shows captions greyed and italic below the transcript, redraws each one at most once per animation frame (`src/web/data/captionFrames.ts`), and drops them all when the stream disconnects, capture ends or you open another incident.

## Diagnostics: watch one event go through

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

## Editing the postmortem

Step 9 writes drafts; a person can then edit one. Every save is a new revision, and the history keeps both kinds (`source: "generated"` or `"edited"`).

- **Saving an edit** (`PUT /api/incidents/:id/postmortem`, `src/server/http/postmortems.ts`) names the revision it started from. If a newer revision was saved meanwhile, the API answers 409 and the dashboard offers a reload, so nobody silently overwrites someone else's work.
- **A model never displaces an edit** (`src/server/incidents/finalize.ts`). Every draft, whether from the finalizer, late transcript or Regenerate, runs in one per-incident queue and records the revision it started from. Automatic drafts skip an edited postmortem and mark it "Newer call data is available" instead. If an edit lands while a draft is being written, the store's transactional check (`savePostmortemUnlessEdited`) discards the draft.
- **"Regenerate as a new draft"** is the explicit way back: it writes a generated revision on top, and the edit stays in the history.
