import { describe, expect, it } from "vitest";
import type { Postmortem } from "../../shared/domain";
import { LlmError, type AnalysisProposal, type LlmProvider } from "../llm/provider";
import { Analyzer } from "./analyzer";
import { Finalizer, type PostmortemGenerator } from "./finalize";
import { generatePostmortem } from "./postmortem";
import { createHarness, say, type Harness } from "./testing/fixtures";

/** A provider whose analyze() always fails, as with a revoked key. */
class BrokenProvider implements LlmProvider {
    readonly name = "mock" as const;
    readonly model = "broken";
    analyzeCalls = 0;

    async analyze(): Promise<AnalysisProposal> {
        this.analyzeCalls++;
        throw new LlmError("analysis: the API rejected the request (HTTP 401)", false);
    }

    async writePostmortemNarrative() {
        return { summary: "s", impact: "i" };
    }

    async answerQuestion() {
        return "a";
    }
}

function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
}

/** Moves simulated time forward a second at a time, letting async work run in between. */
async function runFor(h: Harness, ms: number): Promise<void> {
    for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
        await h.scheduler.advanceBy(1_000);
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    }
}

describe("Finalizer with a model that keeps failing", () => {
    it("respects the analyzer's back-off, still completes, and stops retrying afterwards", async () => {
        const provider = new BrokenProvider();
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps);
        const statuses: Parameters<PostmortemGenerator>[1][] = [];
        const finalizer = new Finalizer(
            h.deps,
            analyzer,
            async (_id, status) => {
                statuses.push(status);
                return {} as Postmortem;
            },
            () => 0,
            (incidentId) => analyzer.dispose(incidentId),
        );

        say(h, "Sam", "the database is down");
        analyzer.utteranceAdded("inc1");
        h.store.updateIncident("inc1", { state: "ending" });
        const finalizing = finalizer.finalize("inc1");
        await runFor(h, 5 * 60_000);
        await finalizing;

        expect(h.store.getIncident("inc1")?.state).toBe("completed");
        expect(statuses).toEqual([
            {
                complete: false,
                incompleteReason: expect.stringContaining("Analysis had not finished"),
                startedFromRevision: null,
            },
        ]);
        // Two attempts per batch, every 30 s at most, over the 90 s wait.
        expect(provider.analyzeCalls).toBeLessThanOrEqual(10);

        // Once finished, the incident's retry timer is released.
        const calls = provider.analyzeCalls;
        await runFor(h, 60 * 60_000);
        expect(provider.analyzeCalls).toBe(calls);
        expect(h.scheduler.pending).toBe(0);
    });
});

describe("Finalizer postmortem generations", () => {
    it("runs one at a time, so the latest revision reflects the latest analysis", async () => {
        const slowFirst = gate();
        let narratives = 0;
        const provider = new BrokenProvider();
        provider.writePostmortemNarrative = async () => {
            if (++narratives === 1) await slowFirst.promise;
            return { summary: "s", impact: "i" };
        };
        const h = createHarness(provider);
        const finalizer = new Finalizer(
            h.deps,
            new Analyzer(h.deps),
            (incidentId, status) => generatePostmortem(h.deps, incidentId, status),
            () => 0,
        );
        h.store.updateIncident("inc1", { state: "completed" });

        // The first draft starts from analysis revision 0 and is slow...
        const first = finalizer.regenerate("inc1");
        // ...meanwhile analysis moves on and someone asks for another draft.
        say(h, "Sam", "rollback finished");
        h.store.commitAnalysis("inc1", {
            cursorSeq: 1,
            timeline: [],
            actions: [],
            situation: null,
        });
        const second = finalizer.regenerate("inc1");

        await new Promise((resolve) => setImmediate(resolve));
        expect(narratives).toBe(1); // the second waits for the first

        slowFirst.open();
        await Promise.all([first, second]);
        expect(h.store.getLatestPostmortem("inc1")).toMatchObject({
            revision: 2,
            analysisRevision: 1,
        });
    });
});

describe("Finalizer and a person's edits", () => {
    /** A model whose narrative call can be held open, to edit mid-generation. */
    function setup() {
        let held: ReturnType<typeof gate> | null = null;
        const provider = new BrokenProvider();
        let narratives = 0;
        provider.writePostmortemNarrative = async () => {
            narratives++;
            if (held) await held.promise;
            return { summary: "s", impact: "i" };
        };
        const h = createHarness(provider);
        const drainer = { drain: async () => ({ drained: true }), isRetryPending: () => false };
        const finalizer = new Finalizer(
            h.deps,
            drainer,
            (incidentId, status) => generatePostmortem(h.deps, incidentId, status),
            () => 0,
        );
        h.store.updateIncident("inc1", { state: "completed" });
        return {
            h,
            finalizer,
            narratives: () => narratives,
            hold: () => (held = gate()),
            release: () => held?.open(),
        };
    }

    /** New transcript after the report, analyzed, as the late-data path sees it. */
    function lateLine(h: Harness, finalizer: Finalizer) {
        say(h, "Sam", "error rate is climbing again");
        const status = h.store.getAnalysisStatus("inc1");
        h.store.commitAnalysis("inc1", {
            cursorSeq: status.lastSeq,
            timeline: [],
            actions: [],
            situation: null,
        });
        finalizer.utteranceAdded("inc1");
    }

    async function ticks(n = 10) {
        for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
    }

    function history(h: Harness) {
        return (h.store.postmortems.get("inc1") ?? []).map((p) => [p.revision, p.source]);
    }

    it("keeps an edit saved while an automatic regeneration is mid-flight", async () => {
        const t = setup();
        await t.finalizer.regenerate("inc1"); // revision 1, generated

        t.hold();
        lateLine(t.h, t.finalizer);
        await ticks();
        expect(t.narratives()).toBe(2); // the late-data draft is waiting on the model

        const edit = t.h.store.saveEditedPostmortem("inc1", "# Human edit", 1);
        expect(edit.saved?.revision).toBe(2);
        t.release();
        await ticks();

        // The draft was discarded; the edit is still the latest, flagged as
        // having newer call data than the version that was edited.
        expect(history(t.h)).toEqual([
            [1, "generated"],
            [2, "edited"],
        ]);
        expect(t.h.store.getLatestPostmortem("inc1")).toMatchObject({
            markdown: "# Human edit",
            stale: true,
        });
    });

    it("refuses an explicit regenerate when an edit lands before it finishes", async () => {
        const t = setup();
        await t.finalizer.regenerate("inc1");

        t.hold();
        const regenerating = t.finalizer.regenerate("inc1");
        await ticks();
        t.h.store.saveEditedPostmortem("inc1", "# Human edit", 1);
        t.release();

        await expect(regenerating).rejects.toMatchObject({ code: "conflict" });
        expect(t.h.store.getLatestPostmortem("inc1")?.markdown).toBe("# Human edit");
    });

    it("skips automatic regeneration after an edit and flags newer call data", async () => {
        const t = setup();
        await t.finalizer.regenerate("inc1");
        t.h.store.saveEditedPostmortem("inc1", "# Human edit", 1);
        const calls = t.narratives();

        // Late transcript after completion.
        lateLine(t.h, t.finalizer);
        await ticks();
        // A restart that finalizes the incident again.
        t.h.store.updateIncident("inc1", { state: "ending" });
        const finalizing = t.finalizer.finalize("inc1");
        await runFor(t.h, 15_000);
        await finalizing;

        expect(t.narratives()).toBe(calls); // no model call at all
        expect(t.h.store.activity.map((a) => a.message)).toEqual([
            expect.stringContaining("Kept the edited postmortem"), // late data
            expect.stringContaining("Kept the edited postmortem"), // finalize again
        ]);
        expect(history(t.h)).toEqual([
            [1, "generated"],
            [2, "edited"],
        ]);
        expect(t.h.store.getLatestPostmortem("inc1")).toMatchObject({
            markdown: "# Human edit",
            stale: true,
        });
    });

    it("regenerates as a new draft on request, keeping the edit in history", async () => {
        const t = setup();
        await t.finalizer.regenerate("inc1");
        t.h.store.saveEditedPostmortem("inc1", "# Human edit", 1);

        const draft = await t.finalizer.regenerate("inc1");

        expect(draft).toMatchObject({ revision: 3, source: "generated", stale: false });
        expect(history(t.h)).toEqual([
            [1, "generated"],
            [2, "edited"],
            [3, "generated"],
        ]);
        expect(t.h.store.postmortems.get("inc1")?.[1].markdown).toBe("# Human edit");
    });
});
