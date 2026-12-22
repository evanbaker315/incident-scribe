# Privacy and data

What Recall, this app and the Anthropic API store, and what zero data retention covers. Part of [Incident Scribe](../README.md).

- **Recall** stores the recording media for 24 hours (`retention: {type: "timed", hours: 24}`), with video turned off. "Delete Recall media now" on a finished incident deletes it sooner ([Delete Bot Media](https://docs.recall.ai/reference/bot_delete_media_create)).
- **This app** stores transcripts in `data/incident-scribe.db`. Delete an incident from the dashboard, or delete the file.
- **Raw webhook bodies** are kept only for debugging. At startup and every hour, `src/server/store/payloadExpiry.ts` replaces them with `{"expired": true}`: after 24 hours for unmatched events (other bots in your Recall workspace) and 7 days for processed and failed ones, configurable with `EXPIRE_UNMATCHED_PAYLOADS_AFTER_HOURS` and `EXPIRE_PROCESSED_PAYLOADS_AFTER_HOURS` (the second covers failed events too). Pending events keep their bodies until they are processed, because startup recovery replays them from the stored body. Rows are never deleted, so a late retry is still recognized by its `webhook-id`.
- **The Anthropic API** receives transcript excerpts and the incident record for analysis.

## Zero data retention

Tick **Zero data retention on Recall** when you open an incident. The app then sends `recording_config.retention: null` (leaving the field out would apply Recall's default, which keeps media forever), stores the choice on the incident (`incidents.retention`, `"none"`), and shows a ZDR pill. Recall supports ZDR with `recallai_streaming` only in `prioritize_low_latency` mode with `language_code: "en"`, which is what this app uses.

What it covers, per [Zero Data Retention](https://docs.recall.ai/docs/zero-data-retention) and [Storage and Data Retention](https://docs.recall.ai/docs/storage-and-playback):

- ZDR stops Recall from storing **recording media**: audio, video, the transcript, participant events and speaker timelines.
- It does not cover API and request metadata (resource IDs, statuses, request information), the bot's custom metadata (this app's incident ID) or the bot's meeting URL. Those follow Recall's separate retention.
- Nothing can be recovered after the fact. Whatever the app does not receive and store while the call runs is gone: Recall has no stored transcript to fetch afterwards, so [transcript reconciliation](reliability.md#transcript-reconciliation) is never attempted for a ZDR incident.
- This app still stores the transcript locally and sends incident text to Anthropic. ZDR is about Recall's copy only.

Code: `buildCreateBotRequest()` in `src/server/recall/client.ts`; media deletion in `src/server/incidents/retention.ts`.

Use fictional incidents and get consent from everyone on a test call.
