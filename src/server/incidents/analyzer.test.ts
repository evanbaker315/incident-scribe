import { describe, expect, it } from "vitest";
import {
    LlmError,
    type AnalysisProposal,
    type AnalyzeInput,
    type LlmProvider,
} from "../llm/provider";
import { Analyzer } from "./analyzer";
import type { RecordUpdate } from "./ports";
import { createHarness, say } from "./testing/fixtures";

/** A provider whose analyze() behavior each test scripts. */
class ScriptedProvider implements LlmProvider {
    readonly name = "mock" as const;
    readonly model = "scripted";
    readonly calls: AnalyzeInput[] = [];

    constructor(
        private readonly handler: (input: AnalyzeInput, call: number) => Promise<unknown>,
    ) {}

    analyze(input: AnalyzeInput): Promise<AnalysisProposal> {
        this.calls.push(input);
        return this.handler(input, this.calls.length) as Promise<AnalysisProposal>;
    }

    async writePostmortemNarrative() {
        return { summary: "s", impact: "i" };
    }

    async answerQuestion() {
        return "a";
    }
}

/** Records the first utterance of each batch as an observation, so commits are visible. */
function observe(input: AnalyzeInput): AnalysisProposal {
    return {
        timeline: input.utterances.map((u) => ({
            op: "add" as const,
            kind: "observation" as const,
            summary: `Said: ${u.text}`,
            speaker: u.speaker,
            hypothesisStatus: null,
            evidence: [u.id],
            quote: null,
        })),
        actions: [],
        situation: null,
    };
}

function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
}

describe("Analyzer batching", () => {
    it("batches utterances into one call after 4s of quiet", async () => {
        const provider = new ScriptedProvider(async (input) => observe(input));
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps);

        for (let i = 0; i < 3; i++) {
            say(h, "Sam", `the error rate is at ${30 + i}`);
            analyzer.utteranceAdded("inc1");
            await h.scheduler.advanceBy(1_000);
        }
        // Last utterance at +2s, so the quiet window ends at +6s.
        await h.scheduler.advanceBy(2_999);
        expect(provider.calls).toHaveLength(0);
        await h.scheduler.advanceBy(1);
        expect(provider.calls).toHaveLength(1);
        expect(provider.calls[0].utterances.map((u) => u.id)).toEqual(["U1", "U2", "U3"]);
        expect(h.store.getAnalysisStatus("inc1")).toMatchObject({ cursorSeq: 3, revision: 1 });
        expect(h.events.map((e) => e.type)).toEqual(["timeline", "analysis"]);
    });

    it("runs at most 12s after the first pending utterance during continuous talk", async () => {
        const provider = new ScriptedProvider(async (input) => observe(input));
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps);
        const start = h.scheduler.now();

        for (let i = 0; i < 6; i++) {
            say(h, "Sam", `update number ${i}`);
            analyzer.utteranceAdded("inc1");
            await h.scheduler.advanceBy(3_000);
            if (h.scheduler.now() - start < 12_000) {
                expect(provider.calls).toHaveLength(0);
            }
        }
        expect(provider.calls.length).toBeGreaterThanOrEqual(1);
        expect(provider.calls[0].utterances.map((u) => u.id)).toEqual(["U1", "U2", "U3", "U4"]);
    });

    it("caps a batch and sends earlier utterances as context", async () => {
        const provider = new ScriptedProvider(async (input) => observe(input));
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps, { batchSize: 30, contextSize: 20 });
        for (let i = 0; i < 35; i++) {
            say(h, "Sam", `line ${i}`);
        }
        const { drained } = await analyzer.drain("inc1", 60_000);
        expect(drained).toBe(true);
        expect(provider.calls.map((c) => c.utterances.length)).toEqual([30, 5]);
        expect(provider.calls[1].context.map((u) => u.id)[0]).toBe("U11");
        expect(provider.calls[1].context).toHaveLength(20);
    });
});

describe("Analyzer concurrency", () => {
    it("keeps only one call in flight per incident", async () => {
        const first = gate();
        const provider = new ScriptedProvider(async (input, call) => {
            if (call === 1) await first.promise;
            return observe(input);
        });
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps);

        say(h, "Sam", "errors on checkout");
        analyzer.utteranceAdded("inc1");
        const running = h.scheduler.advanceBy(4_000);
        await Promise.resolve();
        expect(provider.calls).toHaveLength(1);
        expect(analyzer.isBusy("inc1")).toBe(true);

        // More talk while the call is running: no second call yet.
        say(h, "Alex", "the deploy went out at 1002");
        analyzer.utteranceAdded("inc1");
        say(h, "Taylor", "latency is up too");
        analyzer.utteranceAdded("inc1");
        expect(provider.calls).toHaveLength(1);

        first.open();
        await running;
        expect(h.store.getAnalysisStatus("inc1").cursorSeq).toBe(1);

        await h.scheduler.advanceBy(12_000);
        expect(provider.calls).toHaveLength(2);
        expect(provider.calls[1].utterances.map((u) => u.id)).toEqual(["U2", "U3"]);
        expect(h.store.getAnalysisStatus("inc1").cursorSeq).toBe(3);
    });
});

describe("Analyzer failures", () => {
    it("retries once, records the error without moving the cursor, then succeeds 30s later", async () => {
        const provider = new ScriptedProvider(async (input, call) => {
            if (call <= 2) throw new LlmError("analysis: rate limited (HTTP 429)", true);
            return observe(input);
        });
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps);

        say(h, "Sam", "checkout is failing");
        analyzer.utteranceAdded("inc1");
        await h.scheduler.advanceBy(4_000);
        expect(provider.calls).toHaveLength(2); // the call plus one immediate retry
        expect(h.store.getAnalysisStatus("inc1")).toMatchObject({
            cursorSeq: 0,
            error: "analysis: rate limited (HTTP 429)",
        });
        expect(h.events.some((e) => e.type === "analysis" && e.analysis.error !== null)).toBe(true);
        expect(h.store.activity.at(-1)).toMatchObject({ level: "warn", source: "llm" });

        // New talk during the back-off does not trigger an early call.
        say(h, "Sam", "still failing");
        analyzer.utteranceAdded("inc1");
        await h.scheduler.advanceBy(10_000);
        expect(provider.calls).toHaveLength(2);

        await h.scheduler.advanceBy(20_000);
        expect(provider.calls).toHaveLength(3);
        expect(provider.calls[2].utterances.map((u) => u.id)).toEqual(["U1", "U2"]);
        expect(h.store.getAnalysisStatus("inc1")).toMatchObject({ cursorSeq: 2, error: null });
    });

    it("treats malformed provider output as a failure", async () => {
        const provider = new ScriptedProvider(async () => ({ timeline: "nope", actions: [] }));
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps);

        say(h, "Sam", "checkout is failing");
        analyzer.utteranceAdded("inc1");
        await h.scheduler.advanceBy(4_000);
        expect(h.store.getAnalysisStatus("inc1")).toMatchObject({
            cursorSeq: 0,
            revision: 0,
            error: "model output did not match the expected shape",
        });
        expect(h.store.listTimeline("inc1")).toEqual([]);
    });

    it("logs guard rejections to the activity list", async () => {
        const provider = new ScriptedProvider(async () => ({
            timeline: [
                {
                    op: "add",
                    kind: "observation",
                    summary: "Made up",
                    speaker: null,
                    hypothesisStatus: null,
                    evidence: ["U77"],
                    quote: null,
                },
            ],
            actions: [],
            situation: null,
        }));
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps);
        say(h, "Sam", "checkout is failing");
        await analyzer.drain("inc1", 10_000);
        expect(h.store.activity.map((a) => a.message)).toEqual([
            expect.stringContaining("cites utterances that do not exist (U77)"),
        ]);
        expect(h.store.getAnalysisStatus("inc1").cursorSeq).toBe(1);
    });
});

describe("Analyzer.drain", () => {
    it("flushes pending utterances immediately", async () => {
        const provider = new ScriptedProvider(async (input) => observe(input));
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps);
        say(h, "Sam", "checkout is failing");
        analyzer.utteranceAdded("inc1");

        const result = await analyzer.drain("inc1", 30_000);
        expect(result.drained).toBe(true);
        expect(result.analysis.cursorSeq).toBe(1);
        expect(provider.calls).toHaveLength(1);
        expect(h.scheduler.pending).toBe(0); // the debounce timer was cleared
    });

    it("waits for an in-flight batch before resolving", async () => {
        const first = gate();
        const provider = new ScriptedProvider(async (input) => {
            await first.promise;
            return observe(input);
        });
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps);
        say(h, "Sam", "checkout is failing");
        analyzer.utteranceAdded("inc1");
        const running = h.scheduler.advanceBy(4_000);
        await Promise.resolve();
        expect(analyzer.isBusy("inc1")).toBe(true);

        let settled = false;
        const draining = analyzer.drain("inc1", 60_000).then((result) => {
            settled = true;
            return result;
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);

        first.open();
        await running;
        const result = await draining;
        expect(result.drained).toBe(true);
        expect(provider.calls).toHaveLength(1);
    });

    it("gives up after the timeout when the model never answers", async () => {
        const provider = new ScriptedProvider(() => new Promise(() => {}));
        const h = createHarness(provider);
        const analyzer = new Analyzer(h.deps);
        say(h, "Sam", "checkout is failing");

        const draining = analyzer.drain("inc1", 5_000);
        await h.scheduler.advanceBy(5_000);
        expect(await draining).toMatchObject({ drained: false });
    });
});

describe("Analyzer in transcript-only mode", () => {
    it("makes no calls and schedules nothing", async () => {
        const h = createHarness(null);
        const analyzer = new Analyzer(h.deps);
        say(h, "Sam", "checkout is failing");
        analyzer.utteranceAdded("inc1");
        expect(h.scheduler.pending).toBe(0);
        await h.scheduler.advanceBy(60_000);
        expect(h.events).toEqual([]);
        expect(await analyzer.drain("inc1", 1_000)).toMatchObject({ drained: false });
    });
});

describe("Analyzer record updates", () => {
    function recordingHooks() {
        const updates: RecordUpdate[] = [];
        return {
            updates,
            hooks: {
                catchupSent: () => undefined,
                postmortemSaved: () => undefined,
                reconciliationFinished: () => undefined,
                recordUpdated: (_incidentId: string, update: RecordUpdate) => {
                    updates.push(update);
                },
            },
        };
    }

    it("announces each committed batch with the record as it was before", async () => {
        const provider = new ScriptedProvider(async (input) => observe(input));
        const h = createHarness(provider);
        const { updates, hooks } = recordingHooks();
        const analyzer = new Analyzer({ ...h.deps, hooks });

        say(h, "Sam", "the error rate is at 30");
        analyzer.utteranceAdded("inc1");
        await h.scheduler.advanceBy(5_000);
        say(h, "Sam", "now it is at 40");
        analyzer.utteranceAdded("inc1");
        await h.scheduler.advanceBy(5_000);

        expect(updates).toHaveLength(2);
        expect(updates[0]).toMatchObject({ rebuilt: false, before: { timeline: [] } });
        expect(updates[0].timeline.map((e) => e.id)).toEqual(["T1"]);
        expect(updates[1].before.timeline.map((e) => e.id)).toEqual(["T1"]);
        expect(updates[1].timeline.map((e) => e.id)).toEqual(["T2"]);
    });

    it("announces a rebuild with the whole new record and the old one as before", async () => {
        const provider = new ScriptedProvider(async (input) => observe(input));
        const h = createHarness(provider);
        const { updates, hooks } = recordingHooks();
        const analyzer = new Analyzer({ ...h.deps, hooks });

        say(h, "Sam", "the error rate is at 30");
        analyzer.utteranceAdded("inc1");
        await h.scheduler.advanceBy(5_000);
        const outcome = await analyzer.rebuildAfter("inc1", () => undefined);

        expect(outcome.status).toBe("rebuilt");
        const rebuild = updates.at(-1);
        expect(rebuild?.rebuilt).toBe(true);
        expect(rebuild?.before.timeline.map((e) => e.summary)).toEqual([
            "Said: the error rate is at 30",
        ]);
        expect(rebuild?.timeline.map((e) => e.summary)).toEqual(["Said: the error rate is at 30"]);
    });
});
