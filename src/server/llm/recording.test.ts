import { describe, expect, it } from "vitest";
import { VirtualScheduler } from "../lib/clock";
import { MockLlmProvider } from "./mock";
import { LlmError, type AnalyzeInput, type CallInfo } from "./provider";
import { withCallRecording, type ModelCallRecord } from "./recording";

const SECRET_WORDS = "the payments database password is hunter2";

const input: AnalyzeInput = {
    incident: { id: "inc1", title: "Checkout errors", service: null, severity: null },
    timeline: [],
    actions: [],
    situation: null,
    context: [],
    utterances: [
        {
            id: "U1",
            incidentId: "inc1",
            seq: 1,
            participantId: "1",
            speaker: "Jordan Lee",
            text: SECRET_WORDS,
            startedAt: "2026-03-04T10:00:00.000Z",
            startOffsetSec: 0,
            endOffsetSec: 2,
        },
    ],
    participants: ["Jordan Lee"],
};

function recorder() {
    const calls: ModelCallRecord[] = [];
    return {
        calls,
        recordModelCall(call: ModelCallRecord) {
            calls.push(call);
            return calls.length;
        },
    };
}

describe("model call recording", () => {
    it("records purpose, model, timing and tokens, but never prompt or output text", async () => {
        const clock = new VirtualScheduler(Date.parse("2026-03-04T10:00:00.000Z"));
        const inner = new MockLlmProvider();
        // A provider that takes 2.5 s of scheduler time and reports usage.
        inner.analyze = async (_input, info?: CallInfo) => {
            await clock.advanceBy(2500);
            if (info) Object.assign(info, { inputTokens: 900, outputTokens: 120 });
            return { timeline: [], actions: [], situation: null };
        };
        const log = recorder();
        const llm = withCallRecording(inner, log, { incidentId: "inc1", clock });

        const info: CallInfo = {};
        await llm.analyze(input, info);

        expect(log.calls).toEqual([
            {
                incidentId: "inc1",
                purpose: "analyze",
                model: "mock-heuristics",
                startedAt: "2026-03-04T10:00:00.000Z",
                durationMs: 2500,
                inputTokens: 900,
                outputTokens: 120,
                outcome: "ok",
                errorClass: null,
            },
        ]);
        expect(info.modelCallId).toBe(1);
        expect(JSON.stringify(log.calls)).not.toContain("hunter2");
        expect(llm.model).toBe("mock-heuristics");
    });

    it("records failures by class, with refusals kept apart, and still throws", async () => {
        const clock = new VirtualScheduler(0);
        const inner = new MockLlmProvider();
        const log = recorder();
        const llm = withCallRecording(inner, log, { incidentId: null, clock });

        inner.answerQuestion = async () => {
            throw new LlmError(`declined: ${SECRET_WORDS}`, false, "refusal");
        };
        await expect(
            llm.answerQuestion({
                incident: {} as never,
                question: SECRET_WORDS,
                asker: "J",
                timeline: [],
                actions: [],
                situation: null,
            }),
        ).rejects.toThrow(LlmError);

        inner.writePostmortemNarrative = async () => {
            throw new LlmError("rate limited (HTTP 429)", true, "rate_limited");
        };
        await expect(llm.writePostmortemNarrative({} as never)).rejects.toThrow(LlmError);

        expect(log.calls.map((c) => [c.purpose, c.outcome, c.errorClass])).toEqual([
            ["answer", "refusal", "refusal"],
            ["narrative", "error", "rate_limited"],
        ]);
        expect(JSON.stringify(log.calls)).not.toContain("hunter2");
    });

    it("never lets a recording failure break the model call", async () => {
        const llm = withCallRecording(
            new MockLlmProvider(),
            {
                recordModelCall() {
                    throw new Error("database is closed");
                },
            },
            { incidentId: "inc1", clock: new VirtualScheduler(0) },
        );
        await expect(llm.analyze(input)).resolves.toBeDefined();
    });
});
