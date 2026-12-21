import { ZodError } from "zod";
import type { ModelCallSummary } from "../../shared/api";
import type { Scheduler } from "../lib/clock";
import {
    LlmError,
    type AnalysisProposal,
    type AnalyzeInput,
    type CallInfo,
    type LlmProvider,
    type PostmortemInput,
    type PostmortemNarrative,
    type QuestionInput,
} from "./provider";

/**
 * Records every model call for the diagnostics page: what it was for, which
 * model, how long it took, token usage and how it ended.
 *
 * Deliberately not recorded: the prompt, the transcript sent with it and the
 * model's answer. The diagnostics page is meant to be safe to screen-share,
 * and the incident record already holds everything the model produced.
 *
 * The wrapper sits between the workflow and the real provider (see
 * incidents/runtime.ts), so the analyzer, postmortem and chat answers are
 * recorded without any of them knowing about diagnostics.
 */

export type ModelCallRecord = Omit<ModelCallSummary, "id">;

export interface ModelCallRecorder {
    /** Stores one call. Returns its ID, or null when it could not be stored. */
    recordModelCall(call: ModelCallRecord): number | null;
}

type Purpose = ModelCallRecord["purpose"];

export function withCallRecording(
    provider: LlmProvider,
    recorder: ModelCallRecorder,
    context: { incidentId: string | null; clock: Pick<Scheduler, "now"> },
): LlmProvider {
    return new RecordingLlmProvider(provider, recorder, context);
}

class RecordingLlmProvider implements LlmProvider {
    constructor(
        private readonly inner: LlmProvider,
        private readonly recorder: ModelCallRecorder,
        private readonly context: { incidentId: string | null; clock: Pick<Scheduler, "now"> },
    ) {}

    get name(): LlmProvider["name"] {
        return this.inner.name;
    }

    get model(): string {
        return this.inner.model;
    }

    analyze(input: AnalyzeInput, info: CallInfo = {}): Promise<AnalysisProposal> {
        return this.record("analyze", info, () => this.inner.analyze(input, info));
    }

    writePostmortemNarrative(
        input: PostmortemInput,
        info: CallInfo = {},
    ): Promise<PostmortemNarrative> {
        return this.record("narrative", info, () =>
            this.inner.writePostmortemNarrative(input, info),
        );
    }

    answerQuestion(input: QuestionInput, info: CallInfo = {}): Promise<string> {
        return this.record("answer", info, () => this.inner.answerQuestion(input, info));
    }

    private async record<T>(purpose: Purpose, info: CallInfo, run: () => Promise<T>): Promise<T> {
        // The same CallInfo is reused when a caller retries; start clean.
        delete info.inputTokens;
        delete info.outputTokens;
        delete info.modelCallId;
        const { clock } = this.context;
        const startMs = clock.now();
        try {
            const result = await run();
            this.save(purpose, info, startMs, null);
            return result;
        } catch (error) {
            this.save(purpose, info, startMs, error);
            throw error;
        }
    }

    private save(purpose: Purpose, info: CallInfo, startMs: number, error: unknown): void {
        const failure = error === null ? null : classify(error);
        try {
            const id = this.recorder.recordModelCall({
                incidentId: this.context.incidentId,
                purpose,
                model: this.inner.model,
                startedAt: new Date(startMs).toISOString(),
                durationMs: Math.max(0, this.context.clock.now() - startMs),
                inputTokens: info.inputTokens ?? null,
                outputTokens: info.outputTokens ?? null,
                outcome: failure?.outcome ?? "ok",
                errorClass: failure?.errorClass ?? null,
            });
            if (id !== null) info.modelCallId = id;
        } catch (recordError) {
            // Diagnostics must never break the workflow (for example, the
            // incident was deleted while the model was answering).
            console.warn(
                "[llm] could not record a model call:",
                recordError instanceof Error ? recordError.message : recordError,
            );
        }
    }
}

/** A short error class for display. Never the error message, which could quote model output. */
export function classify(error: unknown): {
    outcome: "error" | "refusal";
    errorClass: string;
} {
    if (error instanceof LlmError) {
        return {
            outcome: error.code === "refusal" ? "refusal" : "error",
            errorClass: error.code,
        };
    }
    if (error instanceof ZodError) return { outcome: "error", errorClass: "schema" };
    if (error instanceof Error) return { outcome: "error", errorClass: error.name || "Error" };
    return { outcome: "error", errorClass: "unknown" };
}
