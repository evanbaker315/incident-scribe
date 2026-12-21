import { describe, expect, it } from "vitest";
import type { Postmortem, Utterance } from "../../shared/domain";
import type {
    AnalysisProposal,
    AnalyzeInput,
    LlmProvider,
    SituationProposal,
    TimelineProposal,
} from "../llm/provider";
import type { StoredSegment } from "../recall/normalize";
import { Analyzer } from "./analyzer";
import { SUPERSEDED_BY_REBUILD } from "./chronology";
import { Finalizer } from "./finalize";
import { HookHub } from "./hooks";
import { generatePostmortem } from "./postmortem";
import { Reconciler, type StoredTranscriptSource } from "./reconcile";
import { createHarness, START_MS, type Harness } from "./testing/fixtures";

/**
 * Transcript reconciliation: recovered lines, the chronological rebuild, and
 * how the finalizer waits for it.
 *
 * The call in these tests (offsets are seconds after recording started):
 *    60  Sam   "database exhaustion is suspected"
 *   120  Sam   "we have confirmed database exhaustion"     <- never arrived live
 *   180  Alex  "correction the metrics were misleading we have ruled that out"
 */

const SUSPECTED = "database exhaustion is suspected";
const CONFIRMED = "we have confirmed database exhaustion";
const RULED_OUT = "correction the metrics were misleading we have ruled that out";

/**
 * Stands in for a model that understands the call: it opens a hypothesis,
 * confirms it, or rules it out, always about the record it is shown. Any
 * line it does not recognize is ignored.
 */
class ClaimModel implements LlmProvider {
    readonly name = "mock" as const;
    readonly model = "claims";
    readonly batches: string[][] = [];
    analyzeGate: Promise<void> | null = null;
    narrativeGate: Promise<void> | null = null;
    onAnalyze: (() => void) | null = null;

    async analyze(input: AnalyzeInput): Promise<AnalysisProposal> {
        this.batches.push(input.utterances.map((u) => u.text));
        this.onAnalyze?.();
        if (this.analyzeGate) await this.analyzeGate;
        const timeline: TimelineProposal[] = [];
        let situation: SituationProposal | null = null;
        const hypothesis = input.timeline.find(
            (e) => e.kind === "hypothesis" && e.supersededBy === null,
        );
        for (const u of input.utterances) {
            if (u.text === SUSPECTED) {
                timeline.push({
                    op: "add",
                    kind: "hypothesis",
                    summary: "Database connection exhaustion",
                    speaker: u.speaker,
                    hypothesisStatus: "open",
                    evidence: [u.id],
                    quote: SUSPECTED,
                });
                situation = rootCause("suspected", u.id, SUSPECTED);
            } else if (u.text === CONFIRMED && hypothesis) {
                timeline.push(status(hypothesis.id, "confirmed", u.id, CONFIRMED));
                situation = rootCause("confirmed", u.id, CONFIRMED);
            } else if (u.text === RULED_OUT && hypothesis) {
                timeline.push(status(hypothesis.id, "ruled_out", u.id, "we have ruled that out"));
                situation = rootCause("unknown", u.id, null);
            }
        }
        return { timeline, actions: [], situation };
    }

    async writePostmortemNarrative() {
        if (this.narrativeGate) await this.narrativeGate;
        return { summary: "s", impact: "i" };
    }

    async answerQuestion() {
        return "a";
    }
}

function status(
    id: string,
    hypothesisStatus: "confirmed" | "ruled_out",
    evidence: string,
    quote: string,
): TimelineProposal {
    return { op: "update", id, summary: null, hypothesisStatus, evidence: [evidence], quote };
}

function rootCause(
    state: "suspected" | "confirmed" | "unknown",
    evidence: string,
    quote: string | null,
): SituationProposal {
    return {
        briefing: `Root cause ${state}.`,
        impact: null,
        mitigationStatus: null,
        openQuestions: [],
        rootCause: {
            status: state,
            statement: state === "unknown" ? null : "Database connection exhaustion",
            evidence: [evidence],
            quote,
        },
    };
}

const SPEAKERS: Record<string, string> = { Sam: "p-sam", Alex: "p-alex" };

function at(offsetSec: number): string {
    return new Date(START_MS + offsetSec * 1000).toISOString();
}

function live(h: Harness, speaker: string, text: string, offsetSec: number): Utterance {
    return h.store.addUtterance("inc1", speaker, text, at(offsetSec), {
        participantId: SPEAKERS[speaker],
        startOffsetSec: offsetSec,
        endOffsetSec: offsetSec + 3,
        source: "live",
    });
}

/** A stored segment whose words are spread evenly over three seconds. */
function seg(speaker: string, text: string, offsetSec: number): StoredSegment {
    const words = text.split(" ");
    const step = 3 / words.length;
    return {
        participant: { id: SPEAKERS[speaker], stableId: null, name: speaker, isHost: false },
        words: words.map((word, i) => ({
            text: word,
            startedAt: at(offsetSec + i * step),
            startOffsetSec: offsetSec + i * step,
            endOffsetSec: offsetSec + (i + 0.8) * step,
        })),
    };
}

/** Recall's stored transcript: the whole call, including the line lost live. */
const STORED = [seg("Sam", SUSPECTED, 60), seg("Sam", CONFIRMED, 120), seg("Alex", RULED_OUT, 180)];

class FakeSource implements StoredTranscriptSource {
    calls = 0;
    gate: Promise<void> | null = null;
    fail: Error | null = null;
    constructor(private readonly segments: StoredSegment[] = STORED) {}
    async fetchStoredTranscript(): Promise<StoredSegment[]> {
        this.calls++;
        if (this.gate) await this.gate;
        if (this.fail) throw this.fail;
        return this.segments;
    }
}

function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
}

async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Moves simulated time forward a second at a time, letting async work run in between. */
async function runFor(h: Harness, ms: number): Promise<void> {
    for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
        await h.scheduler.advanceBy(1_000);
        await flush();
    }
}

const REF = { botId: "bot_1", transcriptId: "tr_1", recordingId: "rec_1" };

/** The live part of the call, already captured and analyzed. */
function setup(options: { retention?: "timed_24h" | "none"; source?: FakeSource } = {}) {
    const model = new ClaimModel();
    const h = createHarness(model);
    const hub = new HookHub();
    h.deps.hooks = hub;
    h.store.updateIncident("inc1", { mode: "live", retention: options.retention ?? "timed_24h" });
    const analyzer = new Analyzer(h.deps, { batchSize: 1 });
    const source = options.source ?? new FakeSource();
    const reconciler = new Reconciler({ ...h.deps, store: h.store }, source, analyzer);
    const generations: Postmortem[] = [];
    const finalizer = new Finalizer(
        h.deps,
        analyzer,
        async (incidentId, status) => {
            const saved = await generatePostmortem(h.deps, incidentId, status);
            if (saved) generations.push(saved);
            return saved;
        },
        () => 0,
        () => analyzer.dispose("inc1"),
        undefined,
        reconciler,
    );
    hub.add(finalizer);
    live(h, "Sam", SUSPECTED, 60);
    live(h, "Alex", RULED_OUT, 180);
    return { h, model, analyzer, source, reconciler, finalizer, generations };
}

function currentHypothesis(h: Harness) {
    return h.store
        .listTimeline("inc1")
        .find((e) => e.kind === "hypothesis" && e.supersededBy === null);
}

describe("chronological rebuild after recovery", () => {
    it("does not resurrect a claim the call later disproved", async () => {
        const { h, analyzer, reconciler } = setup();
        await analyzer.drain("inc1", 60_000);
        expect(currentHypothesis(h)?.hypothesisStatus).toBe("ruled_out");
        const before = h.store.listTimeline("inc1").map((e) => e.id);

        const summary = await reconciler.reconcile("inc1", REF);

        expect(summary).toMatchObject({
            status: "done",
            capturedLive: 2,
            storedTranscript: 3,
            recovered: 1,
            possibleDuplicates: 0,
            rebuilt: true,
        });
        // The lost line is back, with a new ID; the existing IDs are unchanged.
        const utterances = h.store.listUtterances("inc1");
        expect(utterances.map((u) => [u.id, u.text, u.source])).toEqual([
            ["U1", SUSPECTED, "live"],
            ["U2", RULED_OUT, "live"],
            ["U3", CONFIRMED, "recovered"],
        ]);
        // Analyzed where it was said: before the correction, so the correction wins.
        expect(h.store.getSituation("inc1")?.rootCause.status).not.toBe("confirmed");
        expect(currentHypothesis(h)?.hypothesisStatus).toBe("ruled_out");
        expect(currentHypothesis(h)?.evidence).toEqual(expect.arrayContaining(["U3", "U2"]));
        // The old record is kept as history, superseded by the rebuild, and
        // the rebuilt entries got new IDs.
        for (const id of before) {
            const old = h.store.listTimeline("inc1").find((e) => e.id === id);
            expect(old?.supersededBy).toBe(SUPERSEDED_BY_REBUILD);
        }
        expect(before).not.toContain(currentHypothesis(h)?.id);
        const status = h.store.getAnalysisStatus("inc1");
        expect(status.cursorSeq).toBe(status.lastSeq);
    });

    it("(for contrast) analyzing the same line as the newest batch would confirm it", async () => {
        const { h, analyzer } = setup();
        await analyzer.drain("inc1", 60_000);
        live(h, "Sam", CONFIRMED, 120); // arrives last, as if it were simply late
        await analyzer.drain("inc1", 60_000);
        expect(h.store.getSituation("inc1")?.rootCause.status).toBe("confirmed");
    });

    it("never analyzes a recovered line as part of a live batch", async () => {
        const { h, model, analyzer } = setup();
        await analyzer.drain("inc1", 60_000);
        h.store.addRecoveredUtterance("inc1", {
            sourceId: "recovered:x:1",
            participantId: "p-sam",
            speaker: "Sam",
            text: CONFIRMED,
            startedAt: at(120),
            startOffsetSec: 120,
            endOffsetSec: 123,
        });
        const { drained } = await analyzer.drain("inc1", 60_000);
        expect(drained).toBe(true);
        expect(model.batches.flat()).not.toContain(CONFIRMED);
        expect(h.store.getSituation("inc1")?.rootCause.status).not.toBe("confirmed");
    });

    it("discards a live batch that was running when the rebuild started", async () => {
        const { h, model, analyzer } = setup();
        const slow = gate();
        model.analyzeGate = slow.promise;
        analyzer.utteranceAdded("inc1");
        // The debounce fires and the live batch waits on the model. (Not
        // awaited: the virtual clock waits for the timer's callback.)
        const ticking = h.scheduler.advanceBy(5_000);
        await flush();
        expect(model.batches).toHaveLength(1);

        const rebuilding = analyzer.rebuildAfter("inc1", () => undefined);
        slow.open();
        const outcome = await rebuilding;
        await ticking;

        expect(outcome.status).toBe("rebuilt");
        // Only the rebuild committed: nothing from the stale live batch.
        expect(h.store.getAnalysisStatus("inc1").revision).toBe(1);
        expect(
            h.store.listTimeline("inc1").filter((e) => e.supersededBy === SUPERSEDED_BY_REBUILD),
        ).toHaveLength(0);
    });

    it("swaps only if the transcript did not change meanwhile, retrying once", async () => {
        const { h, model, analyzer } = setup();
        await analyzer.drain("inc1", 60_000);
        let added = false;
        model.onAnalyze = () => {
            // A late webhook lands during the first rebuild pass.
            if (!added) live(h, "Alex", "late line", 200);
            added = true;
        };
        const outcome = await analyzer.rebuildAfter("inc1", () => undefined);
        expect(outcome.status).toBe("rebuilt");
        // Two passes over the transcript: 2 lines, then 3.
        expect(model.batches.slice(-5)).toHaveLength(5);
        expect(h.store.getAnalysisStatus("inc1").cursorSeq).toBe(3);
    });

    it("gives up after two changed passes, keeps the old record, and resumes live analysis", async () => {
        const { h, model, analyzer } = setup();
        await analyzer.drain("inc1", 60_000);
        const revision = h.store.getAnalysisStatus("inc1").revision;
        let n = 0;
        model.onAnalyze = () => {
            // Another late line during every pass.
            if (n < 10) live(h, "Alex", `late line ${n++}`, 200 + n);
        };
        const outcome = await analyzer.rebuildAfter("inc1", () => undefined);
        expect(outcome).toMatchObject({ status: "failed" });
        expect(h.store.listTimeline("inc1").every((e) => e.supersededBy === null)).toBe(true);
        // The late lines are analyzed by the live analyzer afterwards.
        model.onAnalyze = null;
        await runFor(h, 20_000);
        const status = h.store.getAnalysisStatus("inc1");
        expect(status.cursorSeq).toBe(status.lastSeq);
        expect(status.revision).toBeGreaterThan(revision);
    });
});

describe("recovery from a merged stored segment (live test L3)", () => {
    it("recovers lines missing from inside one long segment, then rebuilds", async () => {
        // Recall's stored transcript returned one speaker's five lines, said
        // over two minutes, as a single segment. Live, lines 3 and 4 are lost.
        const lines = [
            "okay this is the incident call for checkout",
            "error rate is around 35 percent right now",
            "we think the deploy lowered the pool size",
            "starting the rollback of the last deploy now",
            "rollback completed and errors are back to normal",
        ];
        const starts = [204.7, 211.4, 230.7, 236.8, 323.8];
        const segment: StoredSegment = {
            participant: { id: SPEAKERS.Sam, stableId: null, name: "Sam", isHost: false },
            words: lines.flatMap((line, l) =>
                line.split(" ").map((word, i) => ({
                    text: word,
                    startedAt: at(starts[l] + i * 0.3),
                    startOffsetSec: starts[l] + i * 0.3,
                    endOffsetSec: starts[l] + i * 0.3 + 0.2,
                })),
            ),
        };
        const { h, model, reconciler } = setup({ source: new FakeSource([segment]) });
        for (const l of [0, 1, 4]) live(h, "Sam", lines[l], starts[l]);

        const summary = await reconciler.reconcile("inc1", REF);

        expect(summary).toMatchObject({
            status: "done",
            storedTranscript: 5,
            storedWords: 40,
            recovered: 2,
            possibleDuplicates: 0,
            rebuilt: true,
        });
        const recovered = h.store.listUtterances("inc1").filter((u) => u.source === "recovered");
        expect(recovered.map((u) => [u.speaker, u.text, u.startOffsetSec, u.startedAt])).toEqual([
            ["Sam", lines[2], starts[2], at(starts[2])],
            ["Sam", lines[3], starts[3], at(starts[3])],
        ]);
        // The rebuild analyzed the whole transcript in spoken order.
        const lastPass = model.batches.slice(-7).flat();
        expect(lastPass.indexOf(lines[2])).toBeLessThan(lastPass.indexOf(lines[4]));
        expect(lastPass.indexOf(lines[3])).toBeLessThan(lastPass.indexOf(lines[4]));
    });
});

describe("reconciliation and the finalizer", () => {
    it("ending: the finalizer waits for reconciliation, and its first report includes the line", async () => {
        const source = new FakeSource();
        const fetch = gate();
        source.gate = fetch.promise;
        const { h, reconciler, finalizer, generations } = setup({ source });
        h.store.updateIncident("inc1", { state: "ending" });
        const finalizing = finalizer.finalize("inc1");
        void reconciler.reconcile("inc1", REF);

        await runFor(h, 30_000); // well past the quiet period
        expect(generations).toHaveLength(0);
        expect(h.store.getIncident("inc1")?.state).toBe("ending");

        fetch.open();
        await runFor(h, 5_000);
        await finalizing;
        await runFor(h, 5_000);

        expect(h.store.getIncident("inc1")?.state).toBe("completed");
        expect(generations).toHaveLength(1);
        expect(generations[0].complete).toBe(true);
        expect(generations[0].markdown).toContain("U3");
        expect(generations[0].markdown).not.toContain("Confirmed on the call");
    });

    it("finalizing: a reconciliation that lands mid-generation causes exactly one regeneration", async () => {
        const { h, model, reconciler, finalizer, generations } = setup();
        const narrative = gate();
        model.narrativeGate = narrative.promise;
        h.store.updateIncident("inc1", { state: "ending" });
        const finalizing = finalizer.finalize("inc1");
        for (let i = 0; i < 60 && h.store.getIncident("inc1")?.state !== "finalizing"; i++) {
            await runFor(h, 1_000);
        }
        expect(h.store.getIncident("inc1")?.state).toBe("finalizing");

        await reconciler.reconcile("inc1", REF);
        narrative.open();
        await finalizing;
        await runFor(h, 10_000);

        expect(generations).toHaveLength(2);
        expect(generations[0].markdown).not.toContain("U3");
        const latest = h.store.getLatestPostmortem("inc1");
        expect(latest?.markdown).toContain("U3");
        expect(latest?.coversThroughSeq).toBe(3);
        expect(h.store.getIncident("inc1")?.state).toBe("completed");
    });

    it("completed: a reconciliation after the report causes exactly one regeneration", async () => {
        const { h, reconciler, finalizer, generations } = setup();
        h.store.updateIncident("inc1", { state: "ending" });
        const finalizing = finalizer.finalize("inc1");
        await runFor(h, 20_000);
        await finalizing;
        expect(generations).toHaveLength(1);

        await reconciler.reconcile("inc1", REF);
        await runFor(h, 10_000);

        expect(generations).toHaveLength(2);
        expect(generations[1].markdown).toContain("U3");
        expect(generations[1].complete).toBe(true);
        await runFor(h, 120_000);
        expect(generations).toHaveLength(2);
    });

    it("a repeated transcript.done adds no duplicates and no regeneration", async () => {
        const { h, reconciler, finalizer, generations } = setup();
        h.store.updateIncident("inc1", { state: "ending" });
        const finalizing = finalizer.finalize("inc1");
        await reconciler.reconcile("inc1", REF);
        await runFor(h, 20_000);
        await finalizing;
        expect(generations).toHaveLength(1);

        const again = await reconciler.reconcile("inc1", REF);
        await runFor(h, 10_000);

        expect(again).toMatchObject({ status: "done", recovered: 0, capturedLive: 2 });
        expect(h.store.listUtterances("inc1")).toHaveLength(3);
        expect(generations).toHaveLength(1);
    });

    it("a download failure is logged, the job finishes, and the finalizer proceeds", async () => {
        const source = new FakeSource();
        source.fail = new Error("Downloading Recall's transcript returned HTTP 403");
        const { h, reconciler, finalizer, generations } = setup({ source });
        h.store.updateIncident("inc1", { state: "ending" });
        const finalizing = finalizer.finalize("inc1");

        const summary = await reconciler.reconcile("inc1", REF);
        await runFor(h, 20_000);
        await finalizing;

        expect(summary).toMatchObject({ status: "failed", recovered: 0 });
        expect(reconciler.isRunning("inc1")).toBe(false);
        expect(h.store.activity.map((a) => a.message)).toContainEqual(
            expect.stringContaining("Could not fetch Recall's stored transcript"),
        );
        expect(h.store.getIncident("inc1")?.state).toBe("completed");
        expect(generations).toHaveLength(1);
        expect(h.store.listUtterances("inc1")).toHaveLength(2);
    });

    it("never fetches anything for a zero-data-retention incident", async () => {
        const { h, source, reconciler } = setup({ retention: "none" });
        const events: string[] = [];
        h.bus.subscribe("inc1", (event) => events.push(event.type));

        const summary = await reconciler.reconcile("inc1", REF);

        expect(source.calls).toBe(0);
        expect(summary).toMatchObject({ status: "skipped", recovered: 0 });
        expect(summary.reason).toContain("Zero data retention");
        expect(h.store.listUtterances("inc1")).toHaveLength(2);
        expect(h.store.getReconciliation("inc1")?.status).toBe("skipped");
        expect(events).toContain("reconciliation");
    });
});

describe("a lost line that arrives live during the rebuild", () => {
    it("is not inserted a second time as recovered", async () => {
        const { h, analyzer, source } = setup();
        await analyzer.drain("inc1", 60_000);
        // Stands in for the analyzer: Recall's retry delivers the lost line
        // live while the rebuild waits for analysis to pause.
        const rebuilder = {
            async rebuildAfter(_incidentId: string, change: () => void | Promise<void>) {
                live(h, "Sam", CONFIRMED, 120);
                await change();
                return {
                    status: "rebuilt" as const,
                    analysis: h.store.getAnalysisStatus("inc1"),
                };
            },
        };
        const reconciler = new Reconciler({ ...h.deps, store: h.store }, source, rebuilder);

        const summary = await reconciler.reconcile("inc1", REF);

        expect(summary).toMatchObject({ status: "done", recovered: 0, possibleDuplicates: 1 });
        const confirmedLines = h.store.listUtterances("inc1").filter((u) => u.text === CONFIRMED);
        expect(confirmedLines.map((u) => u.source)).toEqual(["live"]);
    });
});
