# Replay mode

How the simulated incident runs through the same code as a live call. Part of [Incident Scribe](../README.md).

`src/server/replay/scenario.ts` is a readable script of a fictional incident. It is turned into webhook payloads with the same shape Recall sends, and fed through `normalize` and `ingest`, the same code a live webhook goes through after the webhook inbox. The simulation uses:

- a virtual clock, so batching, catch-up timing and finalization behave as they would in a real call;
- a deterministic mock model (`src/server/llm/mock.ts`);
- a chat sender that records messages as "simulated" instead of sending them.

Replay posts nothing to Slack or Discord, even when they are configured, unless you set `REPLAY_SEND_OUTPUTS=1`. Then every configured target gets the simulation's updates, each prefixed "[Simulated]".

The webhook inbox is not part of the replay path: there is no signature check, no stored pending row, no per-bot queue (events are applied in order) and no bot-to-incident matching (the incident is known). Those steps have their own tests.
