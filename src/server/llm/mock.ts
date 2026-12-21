import type { ActionItem, RootCause, TimelineEntry, Utterance } from "../../shared/domain";
import { normalizeText } from "../incidents/guards";
import type {
    ActionProposal,
    AnalysisProposal,
    AnalyzeInput,
    LlmProvider,
    PostmortemInput,
    PostmortemNarrative,
    QuestionInput,
    SituationProposal,
    TimelineProposal,
} from "./provider";

/**
 * A deterministic stand-in for a model, used by replay and tests. No network.
 *
 * It reads each utterance on its own with keyword rules, so the result does
 * not depend on how utterances were batched, and builds the situation from
 * the accumulated record. It is not a language model and makes no attempt to
 * understand the call: it exists so the rest of the pipeline (guards,
 * reducer, dashboard, catch-up, postmortem) can be exercised without a key,
 * and so its output is the same on every run.
 *
 * Like a real model, it cites utterance IDs and copies quotes verbatim from
 * the utterance, so its proposals go through the same guards.
 *
 * Owners are only recognized for names that match a participant's first name;
 * a name that is not a known participant is not treated as an owner.
 */

const MAX_SUMMARY_WORDS = 28;
const MAX_ACTION_WORDS = 12;

const HEDGES = [
    "is a hypothesis",
    "hypothesis",
    "might",
    "could be",
    "maybe",
    "possibly",
    "i think",
    "thinks",
    "suspect",
];
const MITIGATION_VERBS = [
    "roll back",
    "rollback",
    "rolling back",
    "revert",
    "restart",
    "restarting",
    "failover",
    "fail over",
    "scale up",
    "scaling up",
];
const INTENT = [
    "lets",
    "we will",
    "well",
    "going to",
    "ill",
    "i will",
    "were",
    "we are",
    "starting",
    "started",
    "kicking off",
    "attempt",
];
const RESULTS = [
    "back to normal",
    "recovered",
    "has recovered",
    "completed",
    "is complete",
    "stabilized",
    "errors have stopped",
];
const DECISIONS = [
    "we decided",
    "decision is",
    "lets",
    "we will",
    "we are going to",
    "were going to",
];
const OBSERVATIONS = [
    "error rate",
    "errors",
    "failing",
    "failures",
    "latency",
    "timeouts",
    "timing out",
    "5xx",
    "500s",
    "alert",
    "alerts",
    "paged",
    "degraded",
    "deployment went out",
    "deploy went out",
    "we saw",
    "we see",
    "investigating",
    "spike",
    "changed the",
    "maxed out",
];
const IMPACT_WORDS = ["error rate", "failing", "customers", "checkout", "declined", "users"];
const NEGATIONS = new Set(["not", "no", "isnt", "hasnt", "havent", "wasnt", "never"]);
const ACTION_STOP_WORDS = new Set(["lets", "also", "but", "because", "then", "okay", "thanks"]);

/**
 * Hand-written analysis for one known line of a scripted scenario. The replay
 * scenario supplies these so the simulated incident reads like real model
 * output. Quotes must be verbatim words from the line: scripted proposals go
 * through the same safeguards as any other model output.
 */
export interface ScriptedLine {
    /** The utterance text this applies to, as transcribed. */
    text: string;
    timeline?: {
        kind: TimelineEntry["kind"];
        summary: string;
        quote: string;
        hypothesisStatus?: "open" | "confirmed" | "ruled_out";
    };
    action?: { description: string; owner: string | null; quote: string };
    /** The situation after this line. Impact and root cause quotes refer to the line they came from. */
    situation?: {
        briefing: string;
        mitigationStatus: string | null;
        openQuestions: string[];
        impact?: { text: string; quote: string; lineText: string };
        rootCause?: {
            status: "unknown" | "suspected" | "confirmed";
            statement: string;
            quote: string;
            lineText: string;
        };
    };
}

export class MockLlmProvider implements LlmProvider {
    readonly name = "mock" as const;
    readonly model: string;
    private readonly script: Map<string, ScriptedLine>;

    /** With a script, known lines get their scripted analysis; anything else uses the heuristics. */
    constructor(script: ScriptedLine[] = []) {
        this.script = new Map(script.map((line) => [normalizeText(line.text), line]));
        this.model = script.length ? "mock-scripted" : "mock-heuristics";
    }

    async analyze(input: AnalyzeInput): Promise<AnalysisProposal> {
        const timeline: TimelineProposal[] = [];
        const actions: ActionProposal[] = [];
        let scriptedSituation: SituationProposal | null = null;
        for (const utterance of input.utterances) {
            const scripted = this.script.get(normalizeText(utterance.text));
            if (scripted) {
                const proposal = fromScript(scripted, utterance, [
                    ...input.context,
                    ...input.utterances,
                ]);
                timeline.push(...proposal.timeline);
                actions.push(...proposal.actions);
                scriptedSituation = proposal.situation ?? scriptedSituation;
                continue;
            }
            const entry = timelineFor(utterance);
            if (entry) {
                timeline.push(entry);
            }
            const action = actionFor(utterance, input.participants);
            if (action) {
                actions.push(action);
            }
        }
        if (this.script.size > 0) {
            // In scripted mode the situation only changes when a scripted line says so.
            return { timeline, actions, situation: scriptedSituation };
        }
        return { timeline, actions, situation: situationFor(input, timeline, actions) };
    }

    async writePostmortemNarrative(input: PostmortemInput): Promise<PostmortemNarrative> {
        const current = input.timeline.filter((entry) => entry.supersededBy === null);
        const count = (kind: TimelineEntry["kind"]) =>
            current.filter((entry) => entry.kind === kind).length;
        const rootCause = input.situation?.rootCause ?? null;
        const cause =
            rootCause?.status === "confirmed"
                ? `The call confirmed the root cause: ${rootCause.statement}.`
                : rootCause?.status === "suspected"
                  ? `A cause was suspected but not confirmed on the call: ${rootCause.statement}.`
                  : "The root cause was not established on the call.";
        return {
            summary: [
                `The team held an incident call for "${input.incident.title}".`,
                `The record has ${count("observation")} observation(s), ${count("hypothesis")} hypothesis(es), ${count("mitigation_attempt")} mitigation attempt(s) and ${count("mitigation_result")} reported mitigation result(s).`,
                cause,
                "This narrative was produced by the deterministic mock provider, not a language model.",
            ].join(" "),
            impact: input.situation?.impact
                ? `As stated on the call: ${input.situation.impact}`
                : "Impact was not established on the call.",
        };
    }

    async answerQuestion(input: QuestionInput): Promise<string> {
        if (!input.situation) {
            return "Nothing has been established on the call yet.";
        }
        return input.situation.briefing;
    }
}

/** Turns one scripted line into proposals that cite the real utterance. */
function fromScript(
    line: ScriptedLine,
    utterance: Utterance,
    known: Utterance[],
): {
    timeline: TimelineProposal[];
    actions: ActionProposal[];
    situation: SituationProposal | null;
} {
    // Impact and root cause may quote an earlier line; cite whichever utterance said it.
    const cite = (lineText: string) => {
        const target = normalizeText(lineText);
        const match = [...known].reverse().find((u) => normalizeText(u.text) === target);
        return match ? [match.id] : [utterance.id];
    };
    const timeline: TimelineProposal[] = line.timeline
        ? [
              {
                  op: "add",
                  kind: line.timeline.kind,
                  summary: line.timeline.summary,
                  speaker: utterance.speaker,
                  hypothesisStatus:
                      line.timeline.kind === "hypothesis"
                          ? (line.timeline.hypothesisStatus ?? "open")
                          : null,
                  evidence: [utterance.id],
                  quote: line.timeline.quote,
              },
          ]
        : [];
    const actions: ActionProposal[] = line.action
        ? [
              {
                  op: "add",
                  description: line.action.description,
                  owner: line.action.owner,
                  status: "open",
                  evidence: [utterance.id],
                  quote: line.action.quote,
              },
          ]
        : [];
    const s = line.situation;
    const situation: SituationProposal | null = s
        ? {
              briefing: s.briefing,
              mitigationStatus: s.mitigationStatus,
              openQuestions: s.openQuestions,
              impact: s.impact
                  ? {
                        text: s.impact.text,
                        evidence: cite(s.impact.lineText),
                        quote: s.impact.quote,
                    }
                  : null,
              rootCause: s.rootCause
                  ? {
                        status: s.rootCause.status,
                        statement: s.rootCause.statement,
                        evidence: cite(s.rootCause.lineText),
                        quote: s.rootCause.quote,
                    }
                  : { status: "unknown", statement: null, evidence: [], quote: null },
          }
        : null;
    return { timeline, actions, situation };
}

// ---------------------------------------------------------------------------
// Per-utterance rules
// ---------------------------------------------------------------------------

function words(utterance: Utterance): string[] {
    return utterance.text.split(/\s+/).filter(Boolean);
}

/** Index of the original word where `phrase` starts, comparing normalized text. */
function findPhrase(original: string[], phrase: string, from = 0): number {
    const target = normalizeText(phrase);
    for (let i = from; i < original.length; i++) {
        const rest = normalizeText(original.slice(i).join(" "));
        if (rest === target || rest.startsWith(`${target} `)) {
            return i;
        }
    }
    return -1;
}

/** First phrase found that is not negated within the three words before it. */
function findTrigger(original: string[], phrases: readonly string[], allowNegated = true): number {
    for (const phrase of phrases) {
        let index = findPhrase(original, phrase);
        while (index >= 0) {
            const before = original.slice(Math.max(0, index - 3), index).map(normalizeText);
            if (allowNegated || !before.some((word) => NEGATIONS.has(word))) {
                return index;
            }
            index = findPhrase(original, phrase, index + 1);
        }
    }
    return -1;
}

/** A verbatim run of the utterance's own words, so it always passes the quote check. */
function window(original: string[], start: number, before: number, after: number): string {
    return original
        .slice(Math.max(0, start - before), Math.min(original.length, start + after))
        .join(" ");
}

function sentence(text: string, maxWords: number): string {
    const list = text.split(/\s+/).filter(Boolean);
    const clipped = list.slice(0, maxWords).join(" ") + (list.length > maxWords ? " …" : "");
    return clipped.charAt(0).toUpperCase() + clipped.slice(1);
}

function timelineFor(utterance: Utterance): TimelineProposal | null {
    const original = words(utterance);
    const text = utterance.text;
    const base = {
        op: "add" as const,
        speaker: utterance.speaker,
        evidence: [utterance.id],
    };

    // Root cause stated as confirmed, with no hedging anywhere in the utterance.
    const rootIndex = findPhrase(original, "root cause");
    const normalized = normalizeText(text);
    const hedged = HEDGES.some((hedge) => ` ${normalized} `.includes(` ${normalizeText(hedge)} `));
    if (rootIndex >= 0 && /\bconfirm(ed)?\b/.test(normalized) && !hedged) {
        const after = original.slice(rootIndex + 2);
        const statement = sentence(after.slice(leadingFiller(after)).join(" "), MAX_SUMMARY_WORDS);
        return {
            ...base,
            kind: "hypothesis",
            summary: `Root cause confirmed: ${statement.charAt(0).toLowerCase()}${statement.slice(1)}`,
            hypothesisStatus: "confirmed",
            quote: window(original, rootIndex, 6, 20),
        };
    }

    const result = findTrigger(original, RESULTS, false);
    if (result >= 0) {
        return {
            ...base,
            kind: "mitigation_result",
            summary: sentence(text, MAX_SUMMARY_WORDS),
            hypothesisStatus: null,
            quote: window(original, result, 8, 6),
        };
    }

    const hedge = findTrigger(original, HEDGES);
    if (hedge >= 0) {
        return {
            ...base,
            kind: "hypothesis",
            summary: sentence(text, MAX_SUMMARY_WORDS),
            hypothesisStatus: "open",
            quote: window(original, hedge, 6, 6),
        };
    }

    const verb = findTrigger(original, MITIGATION_VERBS, false);
    if (verb >= 0 && findTrigger(original, INTENT, false) >= 0) {
        return {
            ...base,
            kind: "mitigation_attempt",
            summary: sentence(text, MAX_SUMMARY_WORDS),
            hypothesisStatus: null,
            quote: window(original, verb, 4, 6),
        };
    }

    const decision = findTrigger(original, DECISIONS, false);
    if (decision >= 0) {
        return {
            ...base,
            kind: "decision",
            summary: sentence(text, MAX_SUMMARY_WORDS),
            hypothesisStatus: null,
            quote: window(original, decision, 2, 8),
        };
    }

    const observation = findTrigger(original, OBSERVATIONS);
    if (observation >= 0) {
        return {
            ...base,
            kind: "observation",
            summary: sentence(text, MAX_SUMMARY_WORDS),
            hypothesisStatus: null,
            quote: window(original, observation, 6, 8),
        };
    }
    return null;
}

/** Skips "is", "was", "confirmed", "as" ... after "root cause". */
function leadingFiller(list: string[]): number {
    const filler = new Set(["is", "was", "has", "been", "confirmed", "as", "now", "that"]);
    let i = 0;
    while (i < list.length && filler.has(normalizeText(list[i]))) {
        i++;
    }
    return i;
}

/** Words after a verb, up to a clause boundary. */
function actionText(original: string[], start: number): string {
    const result: string[] = [];
    for (const word of original.slice(start)) {
        if (ACTION_STOP_WORDS.has(normalizeText(word)) || result.length >= MAX_ACTION_WORDS) {
            break;
        }
        result.push(word);
    }
    return result.join(" ");
}

function actionFor(utterance: Utterance, participants: string[]): ActionProposal | null {
    const original = words(utterance);
    const tokens = original.map(normalizeText);
    const byFirstName = new Map<string, string>();
    for (const name of participants) {
        const first = normalizeText(name.replace(/\(.*?\)/g, " ")).split(" ")[0];
        if (first && !byFirstName.has(first)) {
            byFirstName.set(first, name);
        }
    }

    const make = (owner: string | null, from: number, verbAt: number): ActionProposal | null => {
        const description = actionText(original, verbAt);
        if (description.split(" ").length < 2) {
            return null;
        }
        const quoteEnd = verbAt + description.split(" ").length;
        return {
            op: "add",
            description: sentence(description, MAX_ACTION_WORDS),
            owner,
            status: "open",
            evidence: [utterance.id],
            quote: original.slice(from, quoteEnd).join(" "),
        };
    };

    for (let i = 0; i < tokens.length; i++) {
        const owner = byFirstName.get(tokens[i]);
        if (!owner) {
            continue;
        }
        // "<name> can you take the logs" -> "Take the logs"
        if (tokens[i + 1] === "can" && tokens[i + 2] === "you") {
            return make(owner, i, i + 3);
        }
        // "<name> will check the logs" / "<name> is going to check the logs"
        if (tokens[i + 1] === "will") {
            return make(owner, i, i + 2);
        }
        if (tokens[i + 1] === "is" && tokens[i + 2] === "going" && tokens[i + 3] === "to") {
            return make(owner, i, i + 4);
        }
    }

    // "i will ..." / "i'll ..." -> the speaker volunteers.
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i] === "ill") {
            return make(utterance.speaker, i, i + 1);
        }
        if (tokens[i] === "i" && tokens[i + 1] === "will") {
            return make(utterance.speaker, i, i + 2);
        }
    }

    // Work nobody has taken yet: recorded without an owner.
    for (const phrase of ["someone needs to", "we need to", "can someone", "someone should"]) {
        const index = findPhrase(original, phrase);
        if (index >= 0) {
            return make(null, index, index + normalizeText(phrase).split(" ").length);
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Situation from the accumulated record
// ---------------------------------------------------------------------------

interface Item {
    kind: TimelineEntry["kind"];
    summary: string;
    hypothesisStatus: TimelineEntry["hypothesisStatus"];
    evidence: string[];
    quote: string | null;
}

function situationFor(
    input: AnalyzeInput,
    newEntries: TimelineProposal[],
    newActions: ActionProposal[],
): SituationProposal | null {
    const items: Item[] = [
        ...input.timeline
            .filter((entry) => entry.supersededBy === null)
            .sort((a, b) => idNumber(a.id) - idNumber(b.id)),
        ...newEntries.flatMap((entry) => (entry.op === "add" ? [entry] : [])),
    ];
    const actions: Pick<ActionItem, "description" | "owner">[] = [
        ...input.actions,
        ...newActions.flatMap((action) => (action.op === "add" ? [action] : [])),
    ];
    if (items.length === 0 && actions.length === 0) {
        return input.situation ? null : emptySituation(input);
    }

    const latest = (predicate: (item: Item) => boolean) =>
        [...items].reverse().find((item) => predicate(item) && item.quote !== null);

    const impactItem = latest(
        (item) =>
            item.kind === "observation" &&
            IMPACT_WORDS.some((word) => normalizeText(item.summary).includes(word)),
    );
    const confirmed = latest(
        (item) => item.kind === "hypothesis" && item.hypothesisStatus === "confirmed",
    );
    const suspected = latest(
        (item) => item.kind === "hypothesis" && item.hypothesisStatus === "open",
    );
    const result = latest((item) => item.kind === "mitigation_result");
    const attempt = latest((item) => item.kind === "mitigation_attempt");

    let rootCause: RootCause = { status: "unknown", statement: null, evidence: [], quote: null };
    if (confirmed) {
        rootCause = {
            status: "confirmed",
            statement: confirmed.summary.replace(/^Root cause confirmed: /, ""),
            evidence: confirmed.evidence,
            quote: confirmed.quote,
        };
    } else if (suspected) {
        rootCause = {
            status: "suspected",
            statement: suspected.summary,
            evidence: suspected.evidence,
            quote: suspected.quote,
        };
    }

    const mitigationStatus = result
        ? `Reported on the call: ${result.summary}`
        : attempt
          ? `Attempted, outcome not yet reported: ${attempt.summary}`
          : null;

    const rootLine =
        rootCause.status === "confirmed"
            ? `Root cause (confirmed on the call): ${rootCause.statement}.`
            : rootCause.status === "suspected"
              ? `Root cause not confirmed; current hypothesis: ${rootCause.statement}.`
              : "Root cause unknown.";
    const briefing = [
        impactItem
            ? `Impact: ${impactItem.summary}.`
            : `Investigating ${input.incident.title}; impact not yet stated.`,
        mitigationStatus ? `${mitigationStatus}.` : "No mitigation attempted yet.",
        rootLine,
    ].join(" ");

    const openQuestions: string[] = [];
    if (rootCause.status !== "confirmed") {
        openQuestions.push("What is the root cause?");
    }
    if (!impactItem) {
        openQuestions.push("What is the customer impact?");
    }
    for (const action of actions.filter((a) => a.owner === null).slice(0, 3)) {
        openQuestions.push(`Who owns "${action.description}"?`);
    }

    return {
        briefing,
        impact: impactItem
            ? { text: impactItem.summary, evidence: impactItem.evidence, quote: impactItem.quote }
            : null,
        mitigationStatus,
        openQuestions,
        rootCause,
    };
}

function emptySituation(input: AnalyzeInput): SituationProposal {
    return {
        briefing: `Investigating ${input.incident.title}. Nothing has been established on the call yet.`,
        impact: null,
        mitigationStatus: null,
        openQuestions: ["What is the customer impact?", "What is the root cause?"],
        rootCause: { status: "unknown", statement: null, evidence: [], quote: null },
    };
}

function idNumber(id: string): number {
    const n = Number.parseInt(id.replace(/^\D+/, ""), 10);
    return Number.isFinite(n) ? n : 0;
}
