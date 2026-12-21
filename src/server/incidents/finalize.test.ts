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
