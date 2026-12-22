# Slack and Discord (optional)

How the app can mirror incident updates to a Slack or Discord channel. Part of [Incident Scribe](../README.md).

Set `SLACK_WEBHOOK_URL` (a Slack [incoming webhook](https://api.slack.com/messaging/webhooks)) and/or `DISCORD_WEBHOOK_URL` (a Discord channel webhook), plus optional `SLACK_LABEL` / `DISCORD_LABEL` such as `"#incidents-test"` (quoted: in `.env` an unquoted `#` starts a comment). **New incident** then offers two checkboxes, both unchecked: each incident opts in separately. For an incident that opted in, `src/server/outputs/service.ts` listens to the same workflow hooks as the other modules and posts:

1. **Recording started** (`stateChanged` to `recording`).
2. **Each catch-up** Recall accepted for meeting chat (`catchupSent`). A failed chat send is never mirrored.
3. **The postmortem draft, once**: the first complete, model-generated revision (`postmortemSaved`). Regenerations and edits are not reposted; **Post postmortem again** does that on request.

Meeting text is untrusted, so mentions are defused before posting: Slack text is escaped (`&`, `<`, `>`), `@here` / `@channel` / `@everyone` are broken with a zero-width space, and the request sets `parse: "none"`; Discord gets `allowed_mentions: {parse: []}`, the same `@everyone` / `@here` treatment, and every `[`, `]` and `\` backslash-escaped so no masked Markdown link can form. Text is trimmed to each platform's limits.

**Delivery is best-effort, not exactly-once.** Each decision to post is stored in `output_deliveries` under a unique key (`{incidentId}:{target}:{event}:{sourceId}`), so a repeated app event (a retried webhook, a regenerated report) never sends twice. A 429 or 5xx is retried up to three times, honoring `Retry-After`. But if the request went out and no response came back, the app can't know whether it was posted: the delivery is marked **ambiguous**, is not retried automatically, and can be sent again by hand (which may duplicate it). Failures and ambiguous deliveries also appear in the incident's activity.

The webhook URLs are secrets: anyone holding one can post to the channel. They are never logged, never returned by the API (`/api/health` reports only whether each target is configured and its label), and error text from Slack or Discord is scrubbed of them.
