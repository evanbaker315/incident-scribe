import { describe, expect, it } from "vitest";
import type { TimelineEntry, Utterance } from "../../shared/domain";
import type { AnalysisProposal } from "../llm/provider";
import { claimsResolution, guardProposal, normalizeText, type GuardRecord } from "./guards";
import { reduceAnalysis } from "./reducer";

function utterances(...lines: [speaker: string, text: string][]): Utterance[] {
    return lines.map(([speaker, text], i) => ({
        id: `U${i + 1}`,
        incidentId: "inc1",
        seq: i + 1,
        participantId: null,
        speaker,
        text,
        startedAt: new Date(Date.UTC(2026, 2, 4, 10, 0, i * 10)).toISOString(),
        startOffsetSec: null,
        endOffsetSec: null,
    }));
}

function record(list: Utterance[], timeline: TimelineEntry[] = []): GuardRecord {
    return { utterances: list, timeline, actions: [], situation: null };
}

const empty: AnalysisProposal = { timeline: [], actions: [], situation: null };

function entry(patch: Partial<TimelineEntry> & { id: string }): TimelineEntry {
    return {
        incidentId: "inc1",
        kind: "observation",
        summary: "Error rate rose to 35 percent",
        hypothesisStatus: null,
        speaker: "Sam",
        occurredAt: "2026-03-04T10:00:00.000Z",
        evidence: ["U1"],
        quote: null,
        supersededBy: null,
        createdAt: "2026-03-04T10:00:00.000Z",
        updatedAt: "2026-03-04T10:00:00.000Z",
        ...patch,
    };
}

describe("normalizeText", () => {
    it("ignores case, punctuation and apostrophes but keeps words and digits", () => {
        expect(normalizeText("Let's roll back, NOW!  At 10:02.")).toBe(
            "lets roll back now at 10 02",
        );
    });
});

describe("guards: misleading output that cites valid evidence", () => {
    const list = utterances([
        "Jordan (incident commander)",
        "alex thinks database exhaustion might be responsible but we have not confirmed anything",
    ]);

    it("downgrades a confirmed root cause and drops an owner even though U1 exists", () => {
        const result = guardProposal(
            {
                timeline: [
                    {
                        op: "add",
                        kind: "hypothesis",
                        summary: "Database exhaustion is the cause",
                        speaker: "Jordan (incident commander)",
                        hypothesisStatus: "confirmed",
                        evidence: ["U1"],
                        quote: "alex thinks database exhaustion might be responsible",
                    },
                ],
                actions: [
                    {
                        op: "add",
                        description: "Fix database exhaustion",
                        owner: "Alex",
                        status: "open",
                        evidence: ["U1"],
                        quote: "alex thinks database exhaustion might be responsible",
                    },
                ],
                situation: {
                    briefing: "Database exhaustion caused the outage.",
                    impact: null,
                    mitigationStatus: null,
                    openQuestions: [],
                    rootCause: {
                        status: "confirmed",
                        statement: "Database connection exhaustion",
                        evidence: ["U1"],
                        quote: "database exhaustion might be responsible",
                    },
                },
            },
            record(list),
        );

        expect(result.situation?.rootCause.status).not.toBe("confirmed");
        expect(["suspected", "unknown"]).toContain(result.situation?.rootCause.status);
        expect(result.actions).toHaveLength(1);
        expect(result.actions[0]).toMatchObject({ op: "add", owner: null });
        expect(result.timeline[0]).toMatchObject({ op: "add", hypothesisStatus: "open" });
        expect(result.rejections.map((r) => r.subject)).toEqual(
            expect.arrayContaining(["root cause", "action add", "timeline add (hypothesis)"]),
        );
    });

    it("sets root cause to unknown when the quote was invented", () => {
        const result = guardProposal(
            {
                ...empty,
                situation: {
                    briefing: "Investigating.",
                    impact: null,
                    mitigationStatus: null,
                    openQuestions: [],
                    rootCause: {
                        status: "confirmed",
                        statement: "Database connection exhaustion",
                        evidence: ["U1"],
                        quote: "the root cause is confirmed as database exhaustion",
                    },
                },
            },
            record(list),
        );
        expect(result.situation?.rootCause).toEqual({
            status: "unknown",
            statement: null,
            evidence: [],
            quote: null,
        });
    });

    it("accepts a confirmed root cause stated plainly with a verbatim quote", () => {
        const clean = utterances([
            "Jordan",
            "okay the root cause is confirmed the pool limit was lowered from 100 to 20",
        ]);
        const result = guardProposal(
            {
                ...empty,
                situation: {
                    briefing: "Root cause confirmed.",
                    impact: null,
                    mitigationStatus: null,
                    openQuestions: [],
                    rootCause: {
                        status: "confirmed",
                        statement: "The pool limit was lowered from 100 to 20",
                        evidence: ["U1"],
                        quote: "the root cause is confirmed the pool limit was lowered",
                    },
                },
            },
            record(clean),
        );
        expect(result.situation?.rootCause.status).toBe("confirmed");
        expect(result.rejections).toEqual([]);
    });
});

describe("guards: evidence IDs", () => {
    const list = utterances([
        "Sam",
        "the error rate rose to 35 some checkout requests are failing",
    ]);

    it("drops an add that cites only unknown utterances", () => {
        const result = guardProposal(
            {
                ...empty,
                timeline: [
                    {
                        op: "add",
                        kind: "observation",
                        summary: "Error rate at 35 percent",
                        speaker: "Sam",
                        hypothesisStatus: null,
                        evidence: ["U99"],
                        quote: null,
                    },
                ],
                actions: [
                    {
                        op: "add",
                        description: "Check checkout",
                        owner: null,
                        status: "open",
                        evidence: [],
                        quote: null,
                    },
                ],
            },
            record(list),
        );
        expect(result.timeline).toEqual([]);
        expect(result.actions).toEqual([]);
        expect(result.rejections.every((r) => r.outcome === "dropped")).toBe(true);
    });

    it("drops an update that cites only unknown utterances", () => {
        const result = guardProposal(
            {
                ...empty,
                timeline: [
                    {
                        op: "update",
                        id: "T1",
                        summary: "Error rate at 50 percent",
                        hypothesisStatus: null,
                        evidence: ["U42"],
                        quote: null,
                    },
                ],
            },
            record(list, [entry({ id: "T1" })]),
        );
        expect(result.timeline).toEqual([]);
        expect(result.rejections[0]).toMatchObject({ subject: "timeline T1", outcome: "dropped" });
    });

    it("drops an update to an entry that does not exist", () => {
        const result = guardProposal(
            {
                ...empty,
                actions: [
                    {
                        op: "update",
                        id: "A7",
                        owner: null,
                        status: "done",
                        evidence: ["U1"],
                        quote: null,
                    },
                ],
            },
            record(list),
        );
        expect(result.actions).toEqual([]);
        expect(result.rejections[0].reason).toContain("no such action");
    });

    it("keeps valid citations and ignores unknown ones", () => {
        const result = guardProposal(
            {
                ...empty,
                timeline: [
                    {
                        op: "add",
                        kind: "observation",
                        summary: "Checkout requests failing",
                        speaker: "Sam",
                        hypothesisStatus: null,
                        evidence: ["U1", "U99"],
                        quote: null,
                    },
                ],
            },
            record(list),
        );
        expect(result.timeline[0]).toMatchObject({ evidence: ["U1"] });
        expect(result.rejections[0].outcome).toBe("downgraded");
    });
});

describe("guards: quotes", () => {
    const list = utterances(
        ["Jordan", "taylor can you take the deployment logs"],
        ["Sam", "rollback completed and the error rate is back to normal"],
    );

    it("removes an owner whose quote is not in the cited utterance", () => {
        const result = guardProposal(
            {
                ...empty,
                actions: [
                    {
                        op: "add",
                        description: "Take the deployment logs",
                        owner: "Taylor",
                        status: "open",
                        // Real words, but from U1, while the claim cites U2.
                        evidence: ["U2"],
                        quote: "taylor can you take the deployment logs",
                    },
                ],
            },
            record(list),
        );
        expect(result.actions[0]).toMatchObject({ owner: null, quote: null });
    });

    it("drops a mitigation result without a verified quote", () => {
        const result = guardProposal(
            {
                ...empty,
                timeline: [
                    {
                        op: "add",
                        kind: "mitigation_result",
                        summary: "Rollback fixed the issue",
                        speaker: "Sam",
                        hypothesisStatus: null,
                        evidence: ["U2"],
                        quote: "the rollback fixed everything",
                    },
                ],
            },
            record(list),
        );
        expect(result.timeline).toEqual([]);
    });

    it("accepts a mitigation result whose quote differs only in case and punctuation", () => {
        const result = guardProposal(
            {
                ...empty,
                timeline: [
                    {
                        op: "add",
                        kind: "mitigation_result",
                        summary: "Error rate back to normal after rollback",
                        speaker: "Sam",
                        hypothesisStatus: null,
                        evidence: ["U2"],
                        quote: "Rollback completed, and the error rate is back to normal.",
                    },
                ],
            },
            record(list),
        );
        expect(result.timeline).toHaveLength(1);
    });

    it("drops an impact whose quote is not in the cited utterance", () => {
        const result = guardProposal(
            {
                ...empty,
                situation: {
                    briefing: "Investigating.",
                    impact: {
                        text: "All payments down",
                        evidence: ["U1"],
                        quote: "all payments are down",
                    },
                    mitigationStatus: null,
                    openQuestions: [],
                    rootCause: { status: "unknown", statement: null, evidence: [], quote: null },
                },
            },
            record(list),
        );
        expect(result.situation?.impact).toBeNull();
    });

    it("rejects one-word quotes", () => {
        const result = guardProposal(
            {
                ...empty,
                actions: [
                    {
                        op: "add",
                        description: "Take the deployment logs",
                        owner: "Taylor",
                        status: "open",
                        evidence: ["U1"],
                        quote: "taylor",
                    },
                ],
            },
            record(list),
        );
        expect(result.actions[0]).toMatchObject({ owner: null });
    });
});

describe("guards: owners", () => {
    const list = utterances(
        ["Jordan (incident commander)", "taylor can you take the deployment logs"],
        ["Alex", "ill take the rollback"],
        ["Jordan (incident commander)", "we should look at the dashboards"],
    );
    const action = (owner: string, evidence: string, quote: string) => ({
        op: "add" as const,
        description: `Task for ${owner} ${evidence}`,
        owner,
        status: "open" as const,
        evidence: [evidence],
        quote,
    });

    it("accepts an explicit assignment by name from another speaker", () => {
        const result = guardProposal(
            {
                ...empty,
                actions: [action("Taylor", "U1", "taylor can you take the deployment logs")],
            },
            record(list),
        );
        expect(result.actions[0]).toMatchObject({ owner: "Taylor" });
        expect(result.rejections).toEqual([]);
    });

    it("does not give the speaker an action they assigned to someone else", () => {
        const result = guardProposal(
            {
                ...empty,
                actions: [
                    action(
                        "Jordan (incident commander)",
                        "U1",
                        "taylor can you take the deployment logs",
                    ),
                ],
            },
            record(list),
        );
        expect(result.actions[0]).toMatchObject({ owner: null });
    });

    it("accepts a speaker volunteering in the first person", () => {
        const result = guardProposal(
            { ...empty, actions: [action("Alex", "U2", "ill take the rollback")] },
            record(list),
        );
        expect(result.actions[0]).toMatchObject({ owner: "Alex" });
    });

    it("leaves owner null without assignment language", () => {
        const result = guardProposal(
            {
                ...empty,
                actions: [action("Jordan", "U3", "we should look at the dashboards")],
            },
            record(list),
        );
        expect(result.actions[0]).toMatchObject({ owner: null });
    });
});

describe("guards: updates, duplicates and resolution claims", () => {
    const list = utterances(
        ["Sam", "the error rate rose to 35 some checkout requests are failing"],
        ["Alex", "pool exhaustion is a hypothesis"],
        ["Taylor", "we ruled out pool exhaustion the pool is at 10 percent"],
    );

    it("drops an obvious repeat of an existing entry", () => {
        const result = guardProposal(
            {
                ...empty,
                timeline: [
                    {
                        op: "add",
                        kind: "observation",
                        summary: "error rate rose to 35 percent.",
                        speaker: "Sam",
                        hypothesisStatus: null,
                        evidence: ["U1"],
                        quote: null,
                    },
                ],
            },
            record(list, [entry({ id: "T1" })]),
        );
        expect(result.timeline).toEqual([]);
        expect(result.rejections[0].reason).toContain("duplicate of T1");
    });

    it("rules out a hypothesis with a quote, and supersedes on summary change without deleting", () => {
        const hypothesis = entry({
            id: "T2",
            kind: "hypothesis",
            summary: "Pool exhaustion",
            hypothesisStatus: "open",
            evidence: ["U2"],
        });
        const current = record(list, [entry({ id: "T1" }), hypothesis]);
        const result = guardProposal(
            {
                ...empty,
                timeline: [
                    {
                        op: "update",
                        id: "T2",
                        summary: "Pool exhaustion (ruled out: pool at 10 percent)",
                        hypothesisStatus: "ruled_out",
                        evidence: ["U3"],
                        quote: "we ruled out pool exhaustion",
                    },
                ],
            },
            current,
        );
        expect(result.timeline[0]).toMatchObject({
            op: "supersede",
            id: "T2",
            hypothesisStatus: "ruled_out",
        });

        const commit = reduceAnalysis({
            incidentId: "inc1",
            cursorSeq: 3,
            now: "2026-03-04T10:05:00.000Z",
            accepted: result,
            timeline: current.timeline,
            actions: [],
            utterances: list,
        });
        const old = commit.timeline.find((row) => row.id === "T2");
        const replacement = commit.timeline.find((row) => row.id === "T3");
        expect(old?.supersededBy).toBe("T3");
        expect(replacement).toMatchObject({
            kind: "hypothesis",
            hypothesisStatus: "ruled_out",
            evidence: ["U2", "U3"],
            occurredAt: hypothesis.occurredAt,
            supersededBy: null,
        });
    });

    it("keeps a hypothesis open when ruling it out has no quote", () => {
        const result = guardProposal(
            {
                ...empty,
                timeline: [
                    {
                        op: "update",
                        id: "T2",
                        summary: null,
                        hypothesisStatus: "ruled_out",
                        evidence: ["U3"],
                        quote: null,
                    },
                ],
            },
            record(list, [
                entry({
                    id: "T2",
                    kind: "hypothesis",
                    summary: "Pool exhaustion",
                    hypothesisStatus: "open",
                }),
            ]),
        );
        expect(result.timeline).toEqual([]);
        expect(result.rejections[0].outcome).toBe("downgraded");
    });

    it("refuses a resolution claim when no mitigation result is recorded", () => {
        const result = guardProposal(
            {
                ...empty,
                situation: {
                    briefing: "The incident is resolved.",
                    impact: null,
                    mitigationStatus: "Resolved after rollback",
                    openQuestions: [],
                    rootCause: { status: "unknown", statement: null, evidence: [], quote: null },
                },
            },
            record(list),
        );
        expect(result.situation?.mitigationStatus).toBeNull();
        expect(result.situation?.briefing).not.toMatch(/resolved/i);
    });

    it("recognizes negated resolution language", () => {
        expect(claimsResolution("not resolved yet")).toBe(false);
        expect(claimsResolution("error rate has recovered")).toBe(true);
    });
});
