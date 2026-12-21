import type {
    ActionItem,
    ActionStatus,
    HypothesisStatus,
    Incident,
    RootCauseStatus,
    Situation,
    TimelineEntry,
    TimelineKind,
    Utterance,
} from "../../shared/domain";

/**
 * The one interface every model call goes through.
 *
 * The app ships two implementations: anthropic.ts (the Anthropic API) and
 * mock.ts (deterministic, used by replay and tests). To use another provider,
 * implement this interface and return it from createLlmProvider() in
 * llm/index.ts. Nothing else in the app knows which model is behind it.
 *
 * Providers return *proposals*. The analyzer still validates every proposal
 * against the transcript (incidents/guards.ts) before anything is stored, so
 * a provider never writes incident state directly.
 */
export interface LlmProvider {
    readonly name: "anthropic" | "mock";
    readonly model: string;

    /** Propose changes to the incident record from a batch of new utterances. */
    analyze(input: AnalyzeInput, call?: CallInfo): Promise<AnalysisProposal>;

    /** Write the narrative parts of the postmortem. Everything else is rendered from stored data. */
    writePostmortemNarrative(input: PostmortemInput, call?: CallInfo): Promise<PostmortemNarrative>;

    /** Answer a question typed in meeting chat, from the incident record only. */
    answerQuestion(input: QuestionInput, call?: CallInfo): Promise<string>;
}

/**
 * Facts about one model call, filled in while it runs, for the diagnostics
 * page (llm/recording.ts). It never holds prompt or output text. Callers that
 * do not need it leave it out, and a provider that cannot report usage
 * ignores it.
 */
export interface CallInfo {
    /** Token usage as reported by the API, when it reports it. */
    inputTokens?: number;
    outputTokens?: number;
    /** Set by the recording wrapper: the ID of the stored model_calls row. */
    modelCallId?: number;
}

export interface AnalyzeInput {
    incident: Pick<Incident, "id" | "title" | "service" | "severity">;
    /** Current record, so the model updates existing items instead of duplicating them. */
    timeline: TimelineEntry[];
    actions: ActionItem[];
    situation: Situation | null;
    /** Up to ~20 earlier utterances for context. They may be cited but are already analyzed. */
    context: Utterance[];
    /** The new utterances to analyze. */
    utterances: Utterance[];
    /** Names of people currently in the call, to resolve "Alex will..." to a participant. */
    participants: string[];
}

/** Evidence for a claim: cited utterance IDs plus, for consequential claims, a verbatim quote. */
export interface Evidence {
    evidence: string[];
    quote: string | null;
}

export type TimelineProposal =
    | ({
          op: "add";
          kind: TimelineKind;
          summary: string;
          speaker: string | null;
          hypothesisStatus: HypothesisStatus | null;
      } & Evidence)
    | ({
          op: "update";
          /** Existing entry ID, e.g. "T3". */
          id: string;
          summary: string | null;
          hypothesisStatus: HypothesisStatus | null;
      } & Evidence);

export type ActionProposal =
    | ({
          op: "add";
          description: string;
          owner: string | null;
          status: ActionStatus;
      } & Evidence)
    | ({
          op: "update";
          /** Existing action ID, e.g. "A2". */
          id: string;
          owner: string | null;
          status: ActionStatus | null;
      } & Evidence);

export interface SituationProposal {
    briefing: string;
    impact: ({ text: string } & Evidence) | null;
    mitigationStatus: string | null;
    openQuestions: string[];
    rootCause: { status: RootCauseStatus; statement: string | null } & Evidence;
}

export interface AnalysisProposal {
    timeline: TimelineProposal[];
    actions: ActionProposal[];
    /** null when nothing about the overall situation changed. */
    situation: SituationProposal | null;
}

export interface PostmortemInput {
    incident: Incident;
    timeline: TimelineEntry[];
    actions: ActionItem[];
    situation: Situation | null;
    utterances: Utterance[];
}

export interface PostmortemNarrative {
    summary: string;
    impact: string;
}

export interface QuestionInput {
    incident: Incident;
    question: string;
    asker: string;
    timeline: TimelineEntry[];
    actions: ActionItem[];
    situation: Situation | null;
}

/**
 * A short, stable name for what went wrong, shown in diagnostics. Never
 * contains request or response content.
 */
export type LlmErrorCode =
    | "timeout"
    | "connection"
    | "authentication"
    | "permission"
    | "not_found"
    | "rate_limited"
    | "bad_request"
    | "api_error"
    | "refusal"
    | "max_tokens"
    | "empty_reply"
    | "schema"
    | "unexpected";

/** Thrown for any provider failure: network, refusal, or output that does not match the schema. */
export class LlmError extends Error {
    constructor(
        message: string,
        readonly retryable: boolean,
        readonly code: LlmErrorCode = "unexpected",
    ) {
        super(message);
        this.name = "LlmError";
    }
}
