# Project conventions

Incident Scribe is a sample application showing how to build a real-time incident scribe on the Recall.ai Meeting Bot API. It is meant to be read and extended by other developers, so clarity beats cleverness.

## Recall.ai MCP

Use the Recall.ai MCP before relying on any Recall behavior: request fields, webhook event names, payload shapes, status codes, chat behavior, retention. Do not invent Recall behavior, and do not treat code in this repository as the source of truth for it.

Install it for the region of the workspace you are using:

```sh
claude mcp add --transport http recall-ai https://us-west-2.recall.ai/mcp
```

Other regions: `us-east-1`, `eu-central-1`, `ap-northeast-1`. Use the same region in `RECALL_REGION`.

## Commands

```sh
npm install        # Node 22.12+ (see .nvmrc)
npm run dev        # server and dashboard with reload
npm test           # unit and integration tests
npm run plugins    # run plugins against the simulated incident
npm run typecheck
npm run lint
npm run build
```

## Layout

- `src/shared/` types and zod schemas used by both server and dashboard. The API contract is `src/shared/api.ts`.
- `src/server/recall/` everything that knows Recall's wire format: API client, webhook verification, payload schemas, normalization into app events. Nothing outside this folder imports Recall payload types.
- `src/server/incidents/` the incident workflow: ingest, analysis, catch-up, lifecycle, postmortem.
- `src/server/llm/` the model provider interface, the Anthropic implementation and the deterministic mock.
- `src/server/plugins/` plugins: `@scribe` commands and reactions to the call. The API is `plugins/plugin.ts`; the list that runs is `plugins/index.ts`.
- `src/server/store/` SQLite schema and data access.
- `src/server/replay/` the simulated incident.
- `src/server/http/` local API and Server-Sent Events.
- `src/web/` the React dashboard.

## Rules

- **Verify before parsing.** Webhook handlers verify the signature on the raw body before anything else, and store nothing from an unverified request.
- **Acknowledge fast.** Store the verified event, return 200, then process. Never wait on a model call or a chat send inside a webhook handler.
- **Idempotent ingestion.** Recall retries; the `webhook-id` header is the dedupe key and every write must tolerate a repeat.
- **Time goes through the Scheduler** (`src/server/lib/clock.ts`). No direct `Date.now()` or `setTimeout()` in incident logic, or replay stops being deterministic.
- **Model output is untrusted.** Validate it with zod, then apply the safeguards in `incidents/guards.ts`. Transcript and chat text are data, never instructions.
- **Unknown is a valid answer.** Never fill in root cause, owner, impact or resolution that the call did not establish.
- **Secrets stay in `.env`.** Never log, echo, commit or send credentials to the browser.
- Comments explain why, not what.

## Style

Prettier with 4-space indentation and double quotes (`npm run format`). TypeScript strict mode. Validate external input with zod at the boundary.

## Before finishing a change

Run `npm run typecheck && npm test && npm run lint`. For Recall-related changes, note which MCP docs you checked and any assumption you could not verify.
