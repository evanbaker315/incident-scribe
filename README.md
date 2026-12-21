# Incident Scribe

A sample app that sends a [Recall.ai](https://www.recall.ai) meeting bot into an incident call and turns the live conversation into an evidence-backed incident record: a timeline, the current situation, open actions, catch-up briefings for people who join late, and a postmortem draft when the call ends.

> **Status:** under construction. This README is filled in as features land.

## Why incident response

Incident calls are spontaneous, people come and go, and the facts change minute to minute. Recall customers such as [Rootly](https://www.recall.ai/customers/rootly) and [incident.io](https://www.recall.ai/customers/incident-io) capture incident-call context with Recall. This app is a small, readable starting point for a developer building that kind of feature.

## Quickstart: simulated incident (no credentials)

```sh
nvm use            # Node 22.12 or newer
npm install
npm run dev
```

Open http://localhost:5173 and click **Run simulated incident**.

## Live mode

Coming soon: Recall setup, tunnel, webhooks and a Google Meet walkthrough.

**Tested platform:** Google Meet. Other platforms Recall supports are untested with this app.

## License

MIT
