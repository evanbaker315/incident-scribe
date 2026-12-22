import { describe, expect, it } from "vitest";
import { createServer } from "../src/server/app";
import { loadEnv } from "../src/server/config/env";
import { SCRIPTED_ANALYSIS } from "../src/server/replay/scriptedAnalysis";

/**
 * The whole workflow, end to end, on the simulated incident: webhook payloads
 * go through normalize and ingest, the analyzer runs on the mock model, a late
 * joiner gets a catch-up, and the finalizer writes the postmortem.
 */
function server() {
    // No credentials at all: replay must work from a clean setup.
    const env = loadEnv({});
    return createServer({
        env,
        databasePath: ":memory:",
        llm: null,
        llmStatus: { mode: "none", model: null, reason: "not configured" },
        dashboardDir: null,
    });
}

async function runReplay() {
    const app = server();
    const incident = await app.replay.runToCompletion();
    const id = incident.id;
    return {
        incident,
        utterances: app.store.listUtterances(id),
        participants: app.store.listParticipants(id),
        timeline: app.store.listTimeline(id),
        actions: app.store.listActions(id),
        situation: app.store.getSituation(id),
        chat: app.store.listChat(id),
        postmortem: app.store.getLatestPostmortem(id),
        analysis: app.store.getAnalysisStatus(id),
    };
}

describe("simulated incident", () => {
    it("runs the full workflow with no credentials", async () => {
        const run = await runReplay();

        expect(run.incident.mode).toBe("replay");
        expect(run.incident.state).toBe("completed");

        // Transcript and participants came through normalize and ingest.
        expect(run.utterances).toHaveLength(11);
        expect(new Set(run.utterances.map((u) => u.speaker))).toEqual(
            new Set(["Jordan Lee", "Alex Kim", "Priya Shah"]),
        );
        expect(run.participants.map((p) => p.name).sort()).toEqual([
            "Alex Kim",
            "Jordan Lee",
            "Priya Shah",
        ]);

        // Every scripted analysis line matches a line that was actually spoken.
        const spoken = new Set(run.utterances.map((u) => u.text));
        for (const line of SCRIPTED_ANALYSIS) expect(spoken.has(line.text)).toBe(true);

        // Everything was analyzed, and every entry cites real utterances.
        expect(run.analysis.cursorSeq).toBe(run.analysis.lastSeq);
        const ids = new Set(run.utterances.map((u) => u.id));
        expect(run.timeline.length).toBeGreaterThanOrEqual(5);
        for (const entry of run.timeline) {
            expect(entry.evidence.length).toBeGreaterThan(0);
            for (const ref of entry.evidence) expect(ids.has(ref)).toBe(true);
        }
        expect(run.timeline.some((e) => e.kind === "hypothesis")).toBe(true);
        expect(run.timeline.some((e) => e.kind === "mitigation_attempt")).toBe(true);
        expect(run.timeline.some((e) => e.kind === "mitigation_result")).toBe(true);

        // The call never confirmed a root cause, so the record must not either.
        expect(run.situation?.rootCause.status).not.toBe("confirmed");

        // Owners only where someone was explicitly assigned.
        const owners = run.actions.map((a) => a.owner);
        expect(owners).toContain("Alex Kim");
        expect(owners).toContain("Priya Shah");

        // The late joiner got exactly one simulated catch-up; nothing was sent anywhere.
        const catchups = run.chat.filter((m) => m.kind === "catchup");
        expect(catchups).toHaveLength(1);
        expect(catchups[0].status).toBe("simulated");
        expect(catchups[0].text).toContain("Priya Shah");
        expect(run.chat.some((m) => m.direction === "inbound" && m.sender === "Priya Shah")).toBe(
            true,
        );

        // A complete postmortem that keeps root cause unknown and never claims resolution.
        expect(run.postmortem).not.toBeNull();
        expect(run.postmortem?.complete).toBe(true);
        expect(run.postmortem?.coversThroughSeq).toBe(run.analysis.lastSeq);
        expect(run.postmortem?.markdown).toMatch(/root cause/i);
        // The only mention of resolution is the reminder that ending a call is not resolving it.
        expect(run.postmortem?.markdown).toContain("does not mean the incident is resolved");
        expect(run.postmortem?.markdown).not.toMatch(
            /(?<!does not mean the )incident (is|was|has been) resolved/i,
        );
    });

    it("produces the same record every time", async () => {
        const shape = (run: Awaited<ReturnType<typeof runReplay>>) => ({
            timeline: run.timeline.map((e) => [
                e.id,
                e.kind,
                e.summary,
                e.evidence,
                e.supersededBy,
            ]),
            actions: run.actions.map((a) => [a.id, a.description, a.owner, a.status]),
            situation: run.situation && {
                briefing: run.situation.briefing,
                rootCause: run.situation.rootCause.status,
            },
            chat: run.chat.map((m) => [m.kind, m.direction, m.status]),
        });
        const first = shape(await runReplay());
        const second = shape(await runReplay());
        expect(second).toEqual(first);
    });
});

describe("plugins in the simulated incident", () => {
    it("runs plugins that opt in, and answers their commands (what npm run plugins shows)", async () => {
        const lines: string[] = [];
        const app = createServer({
            env: loadEnv({}),
            databasePath: ":memory:",
            llm: null,
            llmStatus: { mode: "none", model: null, reason: "not configured" },
            dashboardDir: null,
            pluginLog: (line) => lines.push(line),
        });
        const incident = await app.replay.runToCompletion();

        // Every action in the scripted incident has an owner, so each gets one ticket.
        const tickets = lines.filter((line) => line.startsWith("[action-tracker] TICKET for "));
        expect(tickets).toHaveLength(app.store.listActions(incident.id).length);
        expect(tickets.length).toBeGreaterThan(0);
        await expect(
            app.plugins.run(incident.id, "runbook", { args: "", asker: "you" }),
        ).resolves.toBe("Runbook for payments-api: https://wiki.example.com/runbooks/payments-api");
    });
});
