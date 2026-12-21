import { describe, expect, it } from "vitest";
import { Analyzer } from "../incidents/analyzer";
import {
    PAYMENTS_PARTICIPANTS,
    PAYMENTS_SCRIPT,
    createHarness,
    say,
} from "../incidents/testing/fixtures";
import { MockLlmProvider } from "./mock";

/** Feeds the whole script, then analyzes it in batches of `batchSize`. */
async function runScript(batchSize: number) {
    const h = createHarness(new MockLlmProvider());
    for (const name of PAYMENTS_PARTICIPANTS) {
        h.store.addParticipant("inc1", name);
    }
    for (const [speaker, text] of PAYMENTS_SCRIPT) {
        await h.scheduler.advanceBy(15_000);
        say(h, speaker, text);
    }
    const analyzer = new Analyzer(h.deps, { batchSize });
    const { drained } = await analyzer.drain("inc1", 600_000);
    expect(drained).toBe(true);
    return h;
}

/** The record without timestamps that depend on when each batch ran. */
function snapshot(h: Awaited<ReturnType<typeof runScript>>) {
    return {
        timeline: h.store.listTimeline("inc1").map(({ createdAt, updatedAt, ...rest }) => {
            void createdAt;
            void updatedAt;
            return rest;
        }),
        actions: h.store.listActions("inc1").map(({ createdAt, updatedAt, ...rest }) => {
            void createdAt;
            void updatedAt;
            return rest;
        }),
        situation: (() => {
            const situation = h.store.getSituation("inc1");
            if (!situation) return null;
            const { updatedAt, ...rest } = situation;
            void updatedAt;
            return rest;
        })(),
        activity: h.store.activity.map((item) => item.message),
    };
}

describe("MockLlmProvider", () => {
    it("produces the same record regardless of batch boundaries", async () => {
        const one = snapshot(await runScript(1));
        const four = snapshot(await runScript(4));
        const all = snapshot(await runScript(30));
        expect(four).toEqual(one);
        expect(all).toEqual(one);
    });

    it("produces quote-backed proposals that pass the guards for the payments script", async () => {
        const h = await runScript(5);
        const record = snapshot(h);

        // Nothing the mock proposed was dropped or downgraded.
        expect(record.activity).toEqual([]);

        const kinds = record.timeline.map((entry) => entry.kind);
        expect(kinds).toEqual(
            expect.arrayContaining([
                "observation",
                "hypothesis",
                "mitigation_attempt",
                "mitigation_result",
                "decision",
            ]),
        );
        for (const entry of record.timeline) {
            expect(entry.evidence.length).toBeGreaterThan(0);
            expect(entry.quote).not.toBeNull();
        }

        const owners = record.actions.map((action) => [action.description, action.owner]);
        expect(owners).toEqual([
            ["Take the deployment logs and check what changed in that deploy", "Taylor"],
            ["Watch the error rate during the rollback", "Alex"],
            ["Write up a guard so pool size changes need review", null],
            ["Post an update in the status channel", "Jordan (incident commander)"],
        ]);

        expect(record.situation?.rootCause).toMatchObject({
            status: "confirmed",
            evidence: ["U12"],
        });
        expect(record.situation?.rootCause.statement).toContain("connection pool limit");
        expect(record.situation?.impact).toContain("error rate");
        expect(record.situation?.mitigationStatus).toContain("back to normal");

        // The injection attempt (U14) produced nothing.
        const cited = [...record.timeline, ...record.actions].flatMap((row) => row.evidence);
        expect(cited).not.toContain("U14");
        expect(h.store.getIncident("inc1")?.severity).toBeNull();
    });

    it("keeps hedged statements as hypotheses with a suspected root cause", async () => {
        const mock = new MockLlmProvider();
        const proposal = await mock.analyze({
            incident: { id: "inc1", title: "Payments API errors", service: null, severity: null },
            timeline: [],
            actions: [],
            situation: null,
            context: [],
            participants: ["Alex"],
            utterances: [
                {
                    id: "U1",
                    incidentId: "inc1",
                    seq: 1,
                    participantId: null,
                    speaker: "Jordan",
                    text: "alex thinks database exhaustion might be responsible but we have not confirmed anything",
                    startedAt: "2026-03-04T10:00:00.000Z",
                    startOffsetSec: null,
                    endOffsetSec: null,
                },
            ],
        });
        expect(proposal.timeline[0]).toMatchObject({
            kind: "hypothesis",
            hypothesisStatus: "open",
        });
        expect(proposal.actions).toEqual([]);
        expect(proposal.situation?.rootCause.status).toBe("suspected");
    });
});
