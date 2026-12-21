import { describe, expect, it } from "vitest";
import type { Incident, Situation, TimelineEntry } from "../../shared/domain";
import { MockLlmProvider } from "../llm/mock";
import { LlmError, type LlmProvider } from "../llm/provider";
import { Analyzer } from "./analyzer";
import { generatePostmortem, renderPostmortemMarkdown } from "./postmortem";
import { PAYMENTS_PARTICIPANTS, PAYMENTS_SCRIPT, createHarness, say } from "./testing/fixtures";

const incident: Incident = {
    id: "inc1",
    title: "Payments API errors",
    service: "payments-api",
    severity: null,
    meetingUrl: null,
    mode: "live",
    state: "completed",
    stateDetail: null,
    botId: null,
    autoCatchup: true,
    analysisMode: "anthropic",
    createdAt: "2026-03-04T10:00:00.000Z",
    recordingStartedAt: "2026-03-04T10:00:05.000Z",
    endedAt: "2026-03-04T10:40:00.000Z",
};

const hypothesis: TimelineEntry = {
    id: "T1",
    incidentId: "inc1",
    kind: "hypothesis",
    summary: "Database connection pool exhaustion",
    hypothesisStatus: "open",
    speaker: "Alex",
    occurredAt: "2026-03-04T10:02:14.000Z",
    evidence: ["U3"],
    quote: "database connection pool exhaustion is a hypothesis",
    supersededBy: null,
    createdAt: "2026-03-04T10:02:20.000Z",
    updatedAt: "2026-03-04T10:02:20.000Z",
};

const situation: Situation = {
    incidentId: "inc1",
    briefing: "Checkout errors on the payments API; a rollback was attempted.",
    impact: null,
    mitigationStatus: "Rollback attempted",
    openQuestions: ["What is the root cause?"],
    rootCause: {
        status: "suspected",
        statement: "Database connection pool exhaustion",
        evidence: ["U3"],
        quote: "database connection pool exhaustion is a hypothesis",
    },
    updatedAt: "2026-03-04T10:05:00.000Z",
};

const RESOLVED_CLAIM = /\b(was|has been|is now|been|incident) resolved\b/i;

describe("renderPostmortemMarkdown", () => {
    const markdown = renderPostmortemMarkdown({
        incident,
        timeline: [hypothesis],
        actions: [
            {
                id: "A1",
                incidentId: "inc1",
                description: "Check the pool *settings*",
                owner: null,
                status: "open",
                evidence: ["U4"],
                quote: null,
                createdAt: "2026-03-04T10:03:00.000Z",
                updatedAt: "2026-03-04T10:03:00.000Z",
            },
        ],
        situation,
        narrative: null,
        narrativeModel: null,
        narrativeNote: "No model is configured.",
        complete: false,
        incompleteReason: "Analysis did not finish before the deadline",
        analysisRevision: 4,
        coversThroughSeq: 12,
        generatedAt: "2026-03-04T10:41:00.000Z",
    });

    it("keeps root cause unknown when it was only suspected", () => {
        const section = markdown.split("## Root cause")[1].split("##")[0];
        expect(section.trim()).toMatch(/^Unknown\. Suspected, not confirmed on the call/);
        expect(markdown).not.toContain("Confirmed on the call");
    });

    it("never declares the incident resolved", () => {
        expect(markdown).not.toMatch(RESOLVED_CLAIM);
        expect(markdown).toContain("A meeting ending does not mean the incident is resolved");
    });

    it("marks the draft for review and explains incompleteness and fallbacks", () => {
        expect(markdown).toContain("**Draft for human review.**");
        expect(markdown).toContain("Incomplete. Analysis did not finish before the deadline");
        expect(markdown).toContain("_No model is configured._");
        expect(markdown).toContain("Not established on the call.");
        expect(markdown).toContain("Owner: Unassigned");
        expect(markdown).toContain("Check the pool \\*settings\\*");
        expect(markdown).toContain("**10:02:14 UTC** · hypothesis (open) · Alex");
    });

    it("says Unknown when nothing was recorded", () => {
        const bare = renderPostmortemMarkdown({
            incident,
            timeline: [],
            actions: [],
            situation: null,
            narrative: null,
            narrativeModel: null,
            narrativeNote: null,
            complete: true,
            incompleteReason: null,
            analysisRevision: 0,
            coversThroughSeq: 0,
            generatedAt: "2026-03-04T10:41:00.000Z",
        });
        expect(bare).toContain("Unknown. The call did not establish a root cause.");
        expect(bare).not.toMatch(RESOLVED_CLAIM);
    });
});

describe("generatePostmortem", () => {
    it("falls back to the stored situation when the narrative model fails", async () => {
        const failing: LlmProvider = {
            name: "anthropic",
            model: "test-model",
            analyze: async () => ({ timeline: [], actions: [], situation: null }),
            writePostmortemNarrative: async () => {
                throw new LlmError("postmortem narrative: rate limited (HTTP 429)", true);
            },
            answerQuestion: async () => "",
        };
        const h = createHarness(failing);
        say(h, "Sam", "checkout is failing");
        h.store.commitAnalysis("inc1", { cursorSeq: 1, timeline: [], actions: [], situation });

        const saved = await generatePostmortem(h.deps, "inc1", {
            complete: true,
            incompleteReason: null,
            startedFromRevision: null,
        });
        if (!saved) throw new Error("the draft was not saved");
        expect(saved).toMatchObject({
            revision: 1,
            analysisRevision: 1,
            coversThroughSeq: 1,
            complete: true,
            stale: false,
            model: "none",
        });
        expect(saved.markdown).toContain(situation.briefing);
        expect(saved.markdown).toContain(
            "The narrative model failed (postmortem narrative: rate limited (HTTP 429))",
        );
        expect(h.events.map((e) => e.type)).toEqual(["activity", "postmortem"]);
    });

    it("renders the payments script end to end with the mock provider", async () => {
        const h = createHarness(new MockLlmProvider());
        for (const name of PAYMENTS_PARTICIPANTS) h.store.addParticipant("inc1", name);
        for (const [speaker, text] of PAYMENTS_SCRIPT) {
            await h.scheduler.advanceBy(15_000);
            say(h, speaker, text);
        }
        const analyzer = new Analyzer(h.deps);
        await analyzer.drain("inc1", 600_000);

        const saved = await generatePostmortem(h.deps, "inc1", {
            complete: true,
            incompleteReason: null,
            startedFromRevision: null,
        });
        if (!saved) throw new Error("the draft was not saved");
        expect(saved.model).toBe("mock-heuristics");
        expect(saved.markdown).toMatch(/Confirmed on the call: the connection pool limit/i);
        expect(saved.markdown).toContain("Owner: Taylor");
        expect(saved.markdown).toContain("Owner: Unassigned");
        expect(saved.markdown).toContain("**Reported result**");
        expect(saved.markdown).not.toMatch(RESOLVED_CLAIM);
        expect(saved.analysisRevision).toBe(h.store.getAnalysisStatus("inc1").revision);
    });
});
