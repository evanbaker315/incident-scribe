import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import {
    ActionStatusSchema,
    HypothesisStatusSchema,
    RootCauseStatusSchema,
    TimelineKindSchema,
} from "../../shared/domain";
import {
    ANALYZE_SYSTEM_PROMPT,
    POSTMORTEM_SYSTEM_PROMPT,
    QUESTION_SYSTEM_PROMPT,
    renderAnalyzeInput,
    renderPostmortemInput,
    renderQuestionInput,
} from "./prompts";
import {
    LlmError,
    type ActionProposal,
    type AnalysisProposal,
    type AnalyzeInput,
    type CallInfo,
    type LlmProvider,
    type PostmortemInput,
    type PostmortemNarrative,
    type QuestionInput,
    type TimelineProposal,
} from "./provider";

/**
 * LlmProvider backed by the Anthropic Messages API.
 *
 * Analysis uses structured outputs: the request carries a JSON schema and the
 * API constrains the model to produce JSON that matches it. That guarantees
 * the *shape* of the answer, not that it is true, so the analyzer still runs
 * every proposal through incidents/guards.ts.
 *
 * This file never logs the API key, prompts or transcript text. Errors are
 * reported by class and HTTP status only.
 */

// ---------------------------------------------------------------------------
// Wire schema
// ---------------------------------------------------------------------------

/*
 * The provider interface uses discriminated unions (add vs update). The wire
 * schema is deliberately flatter: one object shape per list with an `op` enum
 * and nullable fields, because flat objects with enums and nulls are the
 * simplest thing for constrained decoding to follow and for a reader to
 * check. toProposal() maps it onto the interface types and drops items that
 * are missing a field their `op` needs.
 */

const nullableString = (description: string) => z.string().nullable().describe(description);
const evidenceField = z
    .array(z.string())
    .describe('Utterance IDs that support this item, e.g. ["U12", "U14"].');
const quoteField = nullableString(
    "Words copied exactly from one of the cited utterances, or null when not required.",
);

const WireTimelineItem = z.object({
    op: z.enum(["add", "update"]),
    id: nullableString('For "update": the existing entry ID, e.g. "T3". Null for "add".'),
    kind: TimelineKindSchema.nullable().describe('Required for "add". Null for "update".'),
    summary: nullableString('Required for "add". For "update": a corrected summary, or null.'),
    speaker: nullableString('For "add": who said it, as written in the transcript.'),
    hypothesisStatus: HypothesisStatusSchema.nullable().describe(
        'Hypotheses only: "open" when added; "confirmed" or "ruled_out" when the call says so.',
    ),
    evidence: evidenceField,
    quote: quoteField,
});

const WireActionItem = z.object({
    op: z.enum(["add", "update"]),
    id: nullableString('For "update": the existing action ID, e.g. "A2". Null for "add".'),
    description: nullableString('Required for "add": what needs doing. Null for "update".'),
    owner: nullableString("Only a person explicitly assigned or volunteering. Otherwise null."),
    status: ActionStatusSchema.nullable().describe(
        'Required for "add". For "update": new status or null.',
    ),
    evidence: evidenceField,
    quote: quoteField,
});

const WireSituation = z.object({
    briefing: z.string().describe("Two or three sentences a late joiner could read."),
    impact: nullableString("Impact as stated on the call, or null if not stated."),
    impactEvidence: evidenceField,
    impactQuote: quoteField,
    mitigationStatus: nullableString("Current mitigation status, or null if none."),
    openQuestions: z.array(z.string()),
    rootCauseStatus: RootCauseStatusSchema,
    rootCauseStatement: nullableString('Null when rootCauseStatus is "unknown".'),
    rootCauseEvidence: evidenceField,
    rootCauseQuote: quoteField,
});

export const WireAnalysisSchema = z.object({
    timeline: z.array(WireTimelineItem),
    actions: z.array(WireActionItem),
    situation: WireSituation.nullable().describe("Null when nothing about the situation changed."),
});
export type WireAnalysis = z.infer<typeof WireAnalysisSchema>;

const WireNarrativeSchema = z.object({
    summary: z.string(),
    impact: z.string(),
});

/** Maps the flat wire format onto the provider interface. Exported for tests. */
export function toProposal(wire: WireAnalysis): { proposal: AnalysisProposal; dropped: number } {
    let dropped = 0;
    const timeline: TimelineProposal[] = [];
    for (const item of wire.timeline) {
        if (item.op === "add") {
            if (!item.kind || !item.summary) {
                dropped++;
                continue;
            }
            timeline.push({
                op: "add",
                kind: item.kind,
                summary: item.summary,
                speaker: item.speaker,
                hypothesisStatus: item.hypothesisStatus,
                evidence: item.evidence,
                quote: item.quote,
            });
        } else {
            if (!item.id) {
                dropped++;
                continue;
            }
            timeline.push({
                op: "update",
                id: item.id,
                summary: item.summary,
                hypothesisStatus: item.hypothesisStatus,
                evidence: item.evidence,
                quote: item.quote,
            });
        }
    }

    const actions: ActionProposal[] = [];
    for (const item of wire.actions) {
        if (item.op === "add") {
            if (!item.description) {
                dropped++;
                continue;
            }
            actions.push({
                op: "add",
                description: item.description,
                owner: item.owner,
                status: item.status ?? "open",
                evidence: item.evidence,
                quote: item.quote,
            });
        } else {
            if (!item.id) {
                dropped++;
                continue;
            }
            actions.push({
                op: "update",
                id: item.id,
                owner: item.owner,
                status: item.status,
                evidence: item.evidence,
                quote: item.quote,
            });
        }
    }

    const s = wire.situation;
    const proposal: AnalysisProposal = {
        timeline,
        actions,
        situation: s
            ? {
                  briefing: s.briefing,
                  impact: s.impact
                      ? { text: s.impact, evidence: s.impactEvidence, quote: s.impactQuote }
                      : null,
                  mitigationStatus: s.mitigationStatus,
                  openQuestions: s.openQuestions,
                  rootCause: {
                      status: s.rootCauseStatus,
                      statement: s.rootCauseStatement,
                      evidence: s.rootCauseEvidence,
                      quote: s.rootCauseQuote,
                  },
              }
            : null,
    };
    return { proposal, dropped };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export interface AnthropicProviderOptions {
    apiKey: string;
    model: string;
    /** Per-request timeout. The SDK retries on top of this (see maxRetries). */
    timeoutMs?: number;
    /** SDK-level retries for 408/409/429/5xx and connection errors. */
    maxRetries?: number;
}

/*
 * Output budgets. Thinking is on by default for current models and its
 * tokens count toward max_tokens, so these are larger than the visible answer.
 * Effort "low" keeps thinking short: this is extraction from a few utterances
 * on a latency-sensitive path, not open-ended reasoning.
 */
const ANALYZE_MAX_TOKENS = 8000;
const NARRATIVE_MAX_TOKENS = 4000;
const ANSWER_MAX_TOKENS = 2000;

export class AnthropicProvider implements LlmProvider {
    readonly name = "anthropic" as const;
    readonly model: string;
    private readonly client: Anthropic;

    constructor(options: AnthropicProviderOptions) {
        this.model = options.model;
        this.client = new Anthropic({
            apiKey: options.apiKey,
            timeout: options.timeoutMs ?? 60_000,
            // The analyzer retries a failed batch itself, so one SDK retry is
            // enough to ride out a single 429 or 529 without stacking delays.
            maxRetries: options.maxRetries ?? 1,
        });
    }

    async analyze(input: AnalyzeInput, info?: CallInfo): Promise<AnalysisProposal> {
        const format = zodOutputFormat(WireAnalysisSchema);
        const message = await this.call("analysis", info, () =>
            // messages.create() rather than messages.parse(): parse() validates
            // the JSON inside the same promise, so a reply truncated by
            // max_tokens would surface as a generic parse error before we could
            // look at stop_reason. Calling format.parse() ourselves, after the
            // stop_reason checks, keeps those failures distinguishable.
            this.client.messages.create({
                model: this.model,
                max_tokens: ANALYZE_MAX_TOKENS,
                system: ANALYZE_SYSTEM_PROMPT,
                messages: [{ role: "user", content: renderAnalyzeInput(input) }],
                output_config: { effort: "low", format },
            }),
        );
        const text = finalText(message, "analysis");
        let wire: WireAnalysis;
        try {
            wire = format.parse(text);
        } catch {
            // The SDK's message includes zod issue paths, which are safe, but
            // keep ours generic so nothing from the model's output leaks into logs.
            throw new LlmError(
                "analysis output did not match the expected schema",
                false,
                "schema",
            );
        }
        const { proposal, dropped } = toProposal(wire);
        if (dropped > 0) {
            console.warn(`[llm] dropped ${dropped} incomplete item(s) from the analysis output`);
        }
        return proposal;
    }

    async writePostmortemNarrative(
        input: PostmortemInput,
        info?: CallInfo,
    ): Promise<PostmortemNarrative> {
        const format = zodOutputFormat(WireNarrativeSchema);
        const message = await this.call("postmortem narrative", info, () =>
            this.client.messages.create({
                model: this.model,
                max_tokens: NARRATIVE_MAX_TOKENS,
                system: POSTMORTEM_SYSTEM_PROMPT,
                messages: [{ role: "user", content: renderPostmortemInput(input) }],
                output_config: { effort: "low", format },
            }),
        );
        const text = finalText(message, "postmortem narrative");
        try {
            return format.parse(text);
        } catch {
            throw new LlmError(
                "postmortem narrative did not match the expected schema",
                false,
                "schema",
            );
        }
    }

    async answerQuestion(input: QuestionInput, info?: CallInfo): Promise<string> {
        const message = await this.call("question answer", info, () =>
            this.client.messages.create({
                model: this.model,
                max_tokens: ANSWER_MAX_TOKENS,
                system: QUESTION_SYSTEM_PROMPT,
                messages: [{ role: "user", content: renderQuestionInput(input) }],
                output_config: { effort: "low" },
            }),
        );
        return finalText(message, "question answer").trim();
    }

    /**
     * One tiny request to confirm the key and model work. Used at startup so
     * the dashboard can say "transcript only" up front instead of failing on
     * the first batch.
     */
    async ping(timeoutMs: number): Promise<void> {
        await this.call("health check", undefined, () =>
            this.client.messages.create(
                {
                    model: this.model,
                    max_tokens: 64,
                    messages: [{ role: "user", content: "Reply with the word ok." }],
                    output_config: { effort: "low" },
                },
                { timeout: timeoutMs, maxRetries: 0 },
            ),
        );
        // Any completed response proves the key and model are usable; the
        // content (or a max_tokens stop) does not matter here.
    }

    private async call(
        what: string,
        info: CallInfo | undefined,
        request: () => Promise<Anthropic.Message>,
    ): Promise<Anthropic.Message> {
        try {
            const message = await request();
            // Usage is reported even when the reply turns out to be unusable
            // (a refusal or a cut-off answer), so record it before any checks.
            if (info && message.usage) {
                info.inputTokens = message.usage.input_tokens;
                info.outputTokens = message.usage.output_tokens;
            }
            return message;
        } catch (error) {
            throw toLlmError(error, what);
        }
    }
}

/**
 * Checks stop_reason before reading content: a refusal or a truncated reply
 * must not be parsed as if it were a complete answer.
 */
function finalText(message: Anthropic.Message, what: string): string {
    if (message.stop_reason === "refusal") {
        const category = message.stop_details?.category ?? "unspecified";
        throw new LlmError(
            `${what}: the model declined the request (category: ${category})`,
            false,
            "refusal",
        );
    }
    if (message.stop_reason === "max_tokens") {
        throw new LlmError(
            `${what}: the reply was cut off at the output token limit`,
            true,
            "max_tokens",
        );
    }
    const text = message.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("");
    if (text.trim() === "") {
        throw new LlmError(`${what}: the model returned no text`, true, "empty_reply");
    }
    return text;
}

/** Maps SDK errors to LlmError, most specific class first. */
export function toLlmError(error: unknown, what: string): LlmError {
    if (error instanceof LlmError) {
        return error;
    }
    if (error instanceof Anthropic.APIConnectionTimeoutError) {
        return new LlmError(`${what}: the request timed out`, true, "timeout");
    }
    if (error instanceof Anthropic.APIConnectionError) {
        return new LlmError(`${what}: could not reach the Anthropic API`, true, "connection");
    }
    if (error instanceof Anthropic.AuthenticationError) {
        return new LlmError(
            `${what}: authentication failed (check ANTHROPIC_API_KEY)`,
            false,
            "authentication",
        );
    }
    if (error instanceof Anthropic.PermissionDeniedError) {
        return new LlmError(
            `${what}: the API key does not have access (HTTP 403)`,
            false,
            "permission",
        );
    }
    if (error instanceof Anthropic.NotFoundError) {
        return new LlmError(`${what}: model or endpoint not found (HTTP 404)`, false, "not_found");
    }
    if (error instanceof Anthropic.RateLimitError) {
        return new LlmError(`${what}: rate limited (HTTP 429)`, true, "rate_limited");
    }
    if (error instanceof Anthropic.BadRequestError) {
        return new LlmError(
            `${what}: the API rejected the request (HTTP 400)`,
            false,
            "bad_request",
        );
    }
    if (error instanceof Anthropic.APIError) {
        const status = error.status;
        const retryable = status === undefined || status === 408 || status === 409 || status >= 500;
        return new LlmError(
            `${what}: API error (HTTP ${status ?? "unknown"})`,
            retryable,
            "api_error",
        );
    }
    return new LlmError(`${what}: unexpected error`, false);
}
