import { z } from "zod";
import {
    ActionStatusSchema,
    HypothesisStatusSchema,
    RootCauseStatusSchema,
    TimelineKindSchema,
    type ActionItem,
    type ActionStatus,
    type HypothesisStatus,
    type RootCause,
    type Situation,
    type TimelineEntry,
    type TimelineKind,
    type Utterance,
} from "../../shared/domain";
import type {
    ActionProposal,
    AnalysisProposal,
    SituationProposal,
    TimelineProposal,
} from "../llm/provider";

/**
 * Safeguards between a model's proposal and the stored incident record.
 *
 * What these checks do: they make sure every claim points at utterances that
 * exist, that consequential claims (root cause, owner, impact, mitigation
 * results, hypothesis outcomes) quote words that were actually said in the
 * cited utterance, and that hedged language is not promoted to certainty.
 * Anything that fails is dropped or downgraded, and every drop or downgrade is
 * reported so the dashboard can show it.
 *
 * What they do not do: prove the record is correct. A model can cite a real
 * utterance and quote it accurately while still summarizing it wrongly, and a
 * transcript can itself be wrong. The guards reduce hallucination and make the
 * rest visible; the evidence IDs and quotes exist so a human can check.
 *
 * Everything here is a pure function of (proposal, current record).
 */

// ---------------------------------------------------------------------------
// Runtime validation of provider output
// ---------------------------------------------------------------------------

/*
 * Providers are typed, but their output came from a model (or a mock someone
 * edited), so the analyzer validates it before use. Lengths are clipped later
 * rather than rejected here: one over-long summary should not discard a batch.
 */
const EvidenceShape = {
    evidence: z.array(z.string()),
    quote: z.string().nullable(),
};

const TimelineProposalSchema = z.discriminatedUnion("op", [
    z.object({
        op: z.literal("add"),
        kind: TimelineKindSchema,
        summary: z.string(),
        speaker: z.string().nullable(),
        hypothesisStatus: HypothesisStatusSchema.nullable(),
        ...EvidenceShape,
    }),
    z.object({
        op: z.literal("update"),
        id: z.string(),
        summary: z.string().nullable(),
        hypothesisStatus: HypothesisStatusSchema.nullable(),
        ...EvidenceShape,
    }),
]);

const ActionProposalSchema = z.discriminatedUnion("op", [
    z.object({
        op: z.literal("add"),
        description: z.string(),
        owner: z.string().nullable(),
        status: ActionStatusSchema,
        ...EvidenceShape,
    }),
    z.object({
        op: z.literal("update"),
        id: z.string(),
        owner: z.string().nullable(),
        status: ActionStatusSchema.nullable(),
        ...EvidenceShape,
    }),
]);

const SituationProposalSchema = z.object({
    briefing: z.string(),
    impact: z.object({ text: z.string(), ...EvidenceShape }).nullable(),
    mitigationStatus: z.string().nullable(),
    openQuestions: z.array(z.string()),
    rootCause: z.object({
        status: RootCauseStatusSchema,
        statement: z.string().nullable(),
        ...EvidenceShape,
    }),
});

export const AnalysisProposalSchema = z.object({
    timeline: z.array(TimelineProposalSchema),
    actions: z.array(ActionProposalSchema),
    situation: SituationProposalSchema.nullable(),
});

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export type AcceptedTimelineChange =
    | {
          op: "add";
          kind: TimelineKind;
          summary: string;
          speaker: string | null;
          hypothesisStatus: HypothesisStatus | null;
          evidence: string[];
          quote: string | null;
      }
    /** Change a hypothesis's status in place. */
    | {
          op: "status";
          id: string;
          hypothesisStatus: HypothesisStatus;
          evidence: string[];
          quote: string | null;
      }
    /** Replace an entry's summary: a new entry is created and the old one points at it. */
    | {
          op: "supersede";
          id: string;
          summary: string;
          hypothesisStatus: HypothesisStatus | null;
          evidence: string[];
          quote: string | null;
      };

export type AcceptedActionChange =
    | {
          op: "add";
          description: string;
          owner: string | null;
          status: ActionStatus;
          evidence: string[];
          quote: string | null;
      }
    | {
          op: "update";
          id: string;
          /** null leaves the owner unchanged. */
          owner: string | null;
          /** null leaves the status unchanged. */
          status: ActionStatus | null;
          evidence: string[];
          quote: string | null;
      };

export interface AcceptedSituation {
    briefing: string;
    impact: string | null;
    mitigationStatus: string | null;
    openQuestions: string[];
    rootCause: RootCause;
}

export interface Rejection {
    /** What the claim was about, e.g. "timeline add (observation)", "action A2", "root cause". */
    subject: string;
    /** dropped: the change was not applied. downgraded: applied with a weaker claim. */
    outcome: "dropped" | "downgraded";
    reason: string;
}

export interface GuardResult {
    timeline: AcceptedTimelineChange[];
    actions: AcceptedActionChange[];
    /** null leaves the situation unchanged. */
    situation: AcceptedSituation | null;
    rejections: Rejection[];
}

export interface GuardRecord {
    /** Utterances a claim may cite: everything in this incident up to the end of the batch. */
    utterances: Utterance[];
    /** Current timeline, including superseded entries. */
    timeline: TimelineEntry[];
    actions: ActionItem[];
    situation: Situation | null;
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

/**
 * Lowercase, drop apostrophes ("let's" -> "lets", matching how the
 * transcript often spells it), turn other punctuation into spaces and
 * collapse whitespace. Quotes and utterances are compared in this form, so
 * case and punctuation differences never fail a quote, but different words
 * always do. Spelled-out numbers ("thirty five" vs "35") are not reconciled.
 */
export function normalizeText(text: string): string {
    return text
        .toLowerCase()
        .replace(/['’`]/g, "")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

/** Whole-word phrase match on normalized text, so "ex will" does not match "alex will". */
function containsPhrase(normalized: string, phrase: string): boolean {
    return ` ${normalized} `.includes(` ${normalizeText(phrase)} `);
}

function containsAny(normalized: string, phrases: readonly string[]): boolean {
    return phrases.some((phrase) => containsPhrase(normalized, phrase));
}

function clip(text: string, max: number): string {
    const trimmed = text.replace(/\s+/g, " ").trim();
    if (trimmed.length <= max) {
        return trimmed;
    }
    const cut = trimmed.slice(0, max - 1);
    const lastSpace = cut.lastIndexOf(" ");
    return `${lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut}…`;
}

function wordSet(text: string): Set<string> {
    return new Set(normalizeText(text).split(" ").filter(Boolean));
}

/** Token overlap. 1 means the same words regardless of order. */
function similarity(a: string, b: string): number {
    const left = wordSet(a);
    const right = wordSet(b);
    if (left.size === 0 && right.size === 0) {
        return 1;
    }
    let shared = 0;
    for (const word of left) {
        if (right.has(word)) {
            shared++;
        }
    }
    return shared / (left.size + right.size - shared);
}

const DUPLICATE_SIMILARITY = 0.85;
const MIN_QUOTE_WORDS = 2;
const MAX_SUMMARY = 300;
const MAX_QUOTE = 300;
const MAX_BRIEFING = 800;
const MAX_QUESTIONS = 8;

/** Words that mean the speaker is not certain. A "confirmed" claim quoting such an utterance is downgraded. */
export const HEDGING_PHRASES = [
    "might",
    "maybe",
    "think",
    "thinks",
    "thought",
    "hypothesis",
    "not confirmed",
    "havent confirmed",
    "have not confirmed",
    "could be",
    "suspect",
    "suspected",
    "possibly",
    "probably",
    "unclear",
    "not sure",
    "perhaps",
] as const;

/** A confirmed root cause must actually be stated as confirmed or as the cause. */
const CONFIRMING_PHRASES = [
    "confirmed",
    "confirm",
    "root cause",
    "caused by",
    "the cause",
] as const;

/** Language that assigns or accepts work. Owners need one of these in the quote. */
export const ASSIGNMENT_PHRASES = [
    "will",
    "going to",
    "can you take",
    "can you",
    "take the",
    "owns",
    "assigned",
    "ill",
    "i will",
    "is on",
    "please",
] as const;

/** First-person commitments. Required when the owner is the speaker. */
const SELF_ASSIGNMENT_PHRASES = [
    "ill",
    "i will",
    "im going to",
    "i am going to",
    "i can take",
    "i can",
    "ive got",
    "i got",
    "let me",
    "im on",
    "i am on",
    "i own",
    "i take",
] as const;

const RESOLUTION_WORDS = [
    "resolved",
    "recovered",
    "back to normal",
    "fixed",
    "mitigated",
    "all clear",
    "stabilized",
    "fully restored",
] as const;
const NEGATIONS = new Set([
    "not",
    "no",
    "isnt",
    "hasnt",
    "havent",
    "arent",
    "wasnt",
    "yet",
    "unclear",
    "un",
]);

/** True when the text asserts that the problem is over, ignoring negated forms like "not resolved yet". */
export function claimsResolution(text: string): boolean {
    const normalized = normalizeText(text);
    const words = normalized.split(" ");
    for (const phrase of RESOLUTION_WORDS) {
        const target = normalizeText(phrase).split(" ");
        for (let i = 0; i + target.length <= words.length; i++) {
            if (target.every((word, j) => words[i + j] === word)) {
                const before = words.slice(Math.max(0, i - 3), i);
                if (!before.some((word) => NEGATIONS.has(word))) {
                    return true;
                }
            }
        }
    }
    return false;
}

/** "Jordan (incident commander)" -> ["jordan"]; "Taylor Kim" -> ["taylor", "kim"]. */
function nameTokens(name: string): string[] {
    return normalizeText(name.replace(/\(.*?\)/g, " "))
        .split(" ")
        .filter((token) => token.length >= 2);
}

function sameFirstName(a: string, b: string): boolean {
    const left = nameTokens(a)[0];
    const right = nameTokens(b)[0];
    return left !== undefined && left === right;
}

// ---------------------------------------------------------------------------
// Evidence and quote checks
// ---------------------------------------------------------------------------

interface Index {
    byId: Map<string, Utterance>;
}

function checkEvidence(ids: string[], index: Index): { valid: string[]; unknown: string[] } {
    const valid: string[] = [];
    const unknown: string[] = [];
    for (const raw of ids.slice(0, 50)) {
        const id = raw.trim();
        if (index.byId.has(id)) {
            if (!valid.includes(id)) {
                valid.push(id);
            }
        } else if (!unknown.includes(id)) {
            unknown.push(id);
        }
    }
    valid.sort((a, b) => index.byId.get(a)!.seq - index.byId.get(b)!.seq);
    return { valid, unknown };
}

/**
 * Returns the cited utterance that contains the quote, or null. Only cited
 * utterances are searched: a quote that exists somewhere else in the call
 * does not support a claim that cites the wrong evidence.
 */
export function quoteSource(
    quote: string | null,
    evidence: string[],
    index: Index,
): Utterance | null {
    if (!quote) {
        return null;
    }
    const normalizedQuote = normalizeText(quote);
    if (normalizedQuote.split(" ").filter(Boolean).length < MIN_QUOTE_WORDS) {
        return null;
    }
    for (const id of evidence) {
        const utterance = index.byId.get(id);
        if (utterance && containsPhrase(normalizeText(utterance.text), normalizedQuote)) {
            return utterance;
        }
    }
    return null;
}

/**
 * Owner rules. The quote must come from a cited utterance and contain
 * assignment language, and then either:
 *   - the owner is named in the quote ("taylor can you take the logs"), or
 *   - the owner is the speaker and the quote is a first-person commitment
 *     ("i'll take the logs").
 * The second rule is stricter than "the owner is the speaker": otherwise
 * Jordan saying "taylor can you take the logs" could be recorded as Jordan's.
 */
export function checkOwner(
    owner: string,
    quote: string | null,
    evidence: string[],
    index: Index,
): { ok: true } | { ok: false; reason: string } {
    const source = quoteSource(quote, evidence, index);
    if (!source || !quote) {
        return { ok: false, reason: "no quote from a cited utterance supports the assignment" };
    }
    const normalizedQuote = normalizeText(quote);
    if (!containsAny(normalizedQuote, ASSIGNMENT_PHRASES)) {
        return { ok: false, reason: "the quote contains no assignment language" };
    }
    const ownerNames = nameTokens(owner);
    if (ownerNames.length === 0) {
        return { ok: false, reason: "the owner is not a recognizable name" };
    }
    if (ownerNames.some((token) => containsPhrase(normalizedQuote, token))) {
        return { ok: true };
    }
    if (
        sameFirstName(owner, source.speaker) &&
        containsAny(normalizedQuote, SELF_ASSIGNMENT_PHRASES)
    ) {
        return { ok: true };
    }
    return {
        ok: false,
        reason: `${owner} is neither named in the quote nor volunteering as its speaker`,
    };
}

function isHedged(utterance: Utterance): boolean {
    return containsAny(normalizeText(utterance.text), HEDGING_PHRASES);
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

export function guardProposal(proposal: AnalysisProposal, record: GuardRecord): GuardResult {
    const index: Index = { byId: new Map(record.utterances.map((u) => [u.id, u])) };
    const rejections: Rejection[] = [];

    const timeline = guardTimeline(proposal.timeline, record, index, rejections);
    const actions = guardActions(proposal.actions, record, index, rejections);

    const hasMitigationResult =
        record.timeline.some(
            (entry) => entry.kind === "mitigation_result" && entry.supersededBy === null,
        ) || timeline.some((change) => change.op === "add" && change.kind === "mitigation_result");

    const situation = proposal.situation
        ? guardSituation(proposal.situation, record, index, hasMitigationResult, rejections)
        : null;

    return { timeline, actions, situation, rejections };
}

function guardTimeline(
    proposals: TimelineProposal[],
    record: GuardRecord,
    index: Index,
    rejections: Rejection[],
): AcceptedTimelineChange[] {
    const accepted: AcceptedTimelineChange[] = [];
    const byId = new Map(record.timeline.map((entry) => [entry.id, entry]));
    const touched = new Set<string>();

    for (const proposal of proposals) {
        const subject =
            proposal.op === "add" ? `timeline add (${proposal.kind})` : `timeline ${proposal.id}`;

        // Updates may only touch current entries, each at most once per batch.
        const existing = proposal.op === "update" ? byId.get(proposal.id) : undefined;
        if (proposal.op === "update") {
            const problem = !existing
                ? "no such timeline entry"
                : existing.supersededBy !== null
                  ? `entry was already replaced by ${existing.supersededBy}`
                  : touched.has(existing.id)
                    ? "entry was already updated in this batch"
                    : null;
            if (problem) {
                rejections.push({ subject, outcome: "dropped", reason: problem });
                continue;
            }
        }

        const { valid, unknown } = checkEvidence(proposal.evidence, index);
        if (valid.length === 0) {
            rejections.push({
                subject,
                outcome: "dropped",
                reason:
                    unknown.length > 0
                        ? `cites utterances that do not exist (${unknown.join(", ")})`
                        : "cites no evidence",
            });
            continue;
        }
        if (unknown.length > 0) {
            rejections.push({
                subject,
                outcome: "downgraded",
                reason: `ignored citations to utterances that do not exist (${unknown.join(", ")})`,
            });
        }

        // A quote is shown to readers as verbatim speech, so a quote that is
        // not in the cited utterances is removed even when the claim does not
        // strictly need one.
        let quote = proposal.quote ? clip(proposal.quote, MAX_QUOTE) : null;
        const source = quoteSource(quote, valid, index);
        if (quote && !source) {
            rejections.push({
                subject,
                outcome: "downgraded",
                reason: "quote removed: not found in the cited utterances",
            });
            quote = null;
        }

        if (proposal.op === "add") {
            const summary = clip(proposal.summary, MAX_SUMMARY);
            if (summary === "") {
                rejections.push({ subject, outcome: "dropped", reason: "empty summary" });
                continue;
            }

            // Saying a mitigation worked is the claim most likely to be both
            // wrong and acted on, so without a verified quote it is dropped
            // rather than kept in a weaker form. The utterance stays in the
            // transcript for a human to read.
            if (proposal.kind === "mitigation_result" && !source) {
                rejections.push({
                    subject,
                    outcome: "dropped",
                    reason: "a mitigation result needs a quote from the cited utterances",
                });
                continue;
            }

            let hypothesisStatus: HypothesisStatus | null = null;
            if (proposal.kind === "hypothesis") {
                hypothesisStatus = checkHypothesisStatus(
                    proposal.hypothesisStatus ?? "open",
                    source,
                    subject,
                    rejections,
                );
            }

            const duplicate = findDuplicateEntry(proposal.kind, summary, record.timeline, accepted);
            if (duplicate) {
                rejections.push({
                    subject,
                    outcome: "dropped",
                    reason: `duplicate of ${duplicate}`,
                });
                continue;
            }

            accepted.push({
                op: "add",
                kind: proposal.kind,
                summary,
                speaker: proposal.speaker,
                hypothesisStatus,
                evidence: valid,
                quote,
            });
            continue;
        }

        // op: update (existence was checked above)
        if (!existing) {
            continue;
        }

        let status: HypothesisStatus | null = null;
        if (proposal.hypothesisStatus && existing.kind === "hypothesis") {
            const checked = checkHypothesisStatus(
                proposal.hypothesisStatus,
                source,
                subject,
                rejections,
            );
            if (checked !== existing.hypothesisStatus) {
                status = checked;
            }
        }

        const summary = proposal.summary ? clip(proposal.summary, MAX_SUMMARY) : null;
        const summaryChanged =
            summary !== null &&
            summary !== "" &&
            normalizeText(summary) !== normalizeText(existing.summary);

        if (summaryChanged && existing.kind === "mitigation_result" && !source) {
            rejections.push({
                subject,
                outcome: "dropped",
                reason: "changing a mitigation result needs a quote from the cited utterances",
            });
            continue;
        }

        if (summaryChanged) {
            touched.add(existing.id);
            accepted.push({
                op: "supersede",
                id: existing.id,
                summary,
                hypothesisStatus:
                    existing.kind === "hypothesis" ? (status ?? existing.hypothesisStatus) : null,
                evidence: union(existing.evidence, valid),
                quote: quote ?? existing.quote,
            });
        } else if (status !== null) {
            touched.add(existing.id);
            accepted.push({
                op: "status",
                id: existing.id,
                hypothesisStatus: status,
                evidence: union(existing.evidence, valid),
                quote: quote ?? existing.quote,
            });
        }
        // Otherwise the update changed nothing that passed the checks: a no-op.
    }
    return accepted;
}

/**
 * "open" needs only evidence. Settling a hypothesis needs a verified quote,
 * and "confirmed" is refused when the quoted utterance is hedged.
 */
function checkHypothesisStatus(
    requested: HypothesisStatus,
    source: Utterance | null,
    subject: string,
    rejections: Rejection[],
): HypothesisStatus {
    if (requested === "open") {
        return "open";
    }
    if (!source) {
        rejections.push({
            subject,
            outcome: "downgraded",
            reason: `kept open: "${requested}" needs a quote from the cited utterances`,
        });
        return "open";
    }
    if (requested === "confirmed" && isHedged(source)) {
        rejections.push({
            subject,
            outcome: "downgraded",
            reason: `kept open: the quoted utterance (${source.id}) is hedged`,
        });
        return "open";
    }
    return requested;
}

function findDuplicateEntry(
    kind: TimelineKind,
    summary: string,
    existing: TimelineEntry[],
    accepted: AcceptedTimelineChange[],
): string | null {
    for (const entry of existing) {
        if (
            entry.supersededBy === null &&
            entry.kind === kind &&
            similarity(entry.summary, summary) >= DUPLICATE_SIMILARITY
        ) {
            return entry.id;
        }
    }
    for (const change of accepted) {
        if (
            change.op === "add" &&
            change.kind === kind &&
            similarity(change.summary, summary) >= DUPLICATE_SIMILARITY
        ) {
            return "another entry in this batch";
        }
    }
    return null;
}

function guardActions(
    proposals: ActionProposal[],
    record: GuardRecord,
    index: Index,
    rejections: Rejection[],
): AcceptedActionChange[] {
    const accepted: AcceptedActionChange[] = [];
    const byId = new Map(record.actions.map((action) => [action.id, action]));
    const touched = new Set<string>();

    for (const proposal of proposals) {
        const subject = proposal.op === "add" ? "action add" : `action ${proposal.id}`;

        const existing = proposal.op === "update" ? byId.get(proposal.id) : undefined;
        if (proposal.op === "update") {
            const problem = !existing
                ? "no such action"
                : touched.has(existing.id)
                  ? "action was already updated in this batch"
                  : null;
            if (problem) {
                rejections.push({ subject, outcome: "dropped", reason: problem });
                continue;
            }
        }

        const { valid, unknown } = checkEvidence(proposal.evidence, index);
        if (valid.length === 0) {
            rejections.push({
                subject,
                outcome: "dropped",
                reason:
                    unknown.length > 0
                        ? `cites utterances that do not exist (${unknown.join(", ")})`
                        : "cites no evidence",
            });
            continue;
        }
        if (unknown.length > 0) {
            rejections.push({
                subject,
                outcome: "downgraded",
                reason: `ignored citations to utterances that do not exist (${unknown.join(", ")})`,
            });
        }

        let quote = proposal.quote ? clip(proposal.quote, MAX_QUOTE) : null;
        const source = quoteSource(quote, valid, index);
        if (quote && !source) {
            rejections.push({
                subject,
                outcome: "downgraded",
                reason: "quote removed: not found in the cited utterances",
            });
            quote = null;
        }

        let owner: string | null = proposal.owner ? clip(proposal.owner, 100) : null;
        if (owner) {
            const check = checkOwner(owner, quote, valid, index);
            if (!check.ok) {
                rejections.push({
                    subject,
                    outcome: "downgraded",
                    reason: `owner "${owner}" not recorded: ${check.reason}`,
                });
                owner = null;
            }
        }

        let status = proposal.status;
        if (status === "done" && !source) {
            rejections.push({
                subject,
                outcome: "downgraded",
                reason: '"done" needs a quote from the cited utterances',
            });
            status = proposal.op === "add" ? "open" : null;
        }

        if (proposal.op === "add") {
            const description = clip(proposal.description, MAX_SUMMARY);
            if (description === "") {
                rejections.push({ subject, outcome: "dropped", reason: "empty description" });
                continue;
            }
            const duplicate = findDuplicateAction(description, record.actions, accepted);
            if (duplicate) {
                rejections.push({
                    subject,
                    outcome: "dropped",
                    reason: `duplicate of ${duplicate}`,
                });
                continue;
            }
            accepted.push({
                op: "add",
                description,
                owner,
                status: status ?? "open",
                evidence: valid,
                quote,
            });
            continue;
        }

        if (!existing) {
            continue; // checked above
        }
        const ownerChange = owner !== null && owner !== existing.owner ? owner : null;
        const statusChange = status !== null && status !== existing.status ? status : null;
        if (ownerChange === null && statusChange === null) {
            continue;
        }
        touched.add(existing.id);
        accepted.push({
            op: "update",
            id: existing.id,
            owner: ownerChange,
            status: statusChange,
            evidence: union(existing.evidence, valid),
            quote: quote ?? existing.quote,
        });
    }
    return accepted;
}

function findDuplicateAction(
    description: string,
    existing: ActionItem[],
    accepted: AcceptedActionChange[],
): string | null {
    for (const action of existing) {
        if (similarity(action.description, description) >= DUPLICATE_SIMILARITY) {
            return action.id;
        }
    }
    for (const change of accepted) {
        if (
            change.op === "add" &&
            similarity(change.description, description) >= DUPLICATE_SIMILARITY
        ) {
            return "another action in this batch";
        }
    }
    return null;
}

function guardSituation(
    proposal: SituationProposal,
    record: GuardRecord,
    index: Index,
    hasMitigationResult: boolean,
    rejections: Rejection[],
): AcceptedSituation {
    const current = record.situation;

    // Impact is a consequential claim. A proposal that drops impact, or one
    // that fails the checks, keeps the impact already on record rather than
    // erasing an established fact.
    let impact = current?.impact ?? null;
    if (proposal.impact) {
        const { valid } = checkEvidence(proposal.impact.evidence, index);
        if (valid.length > 0 && quoteSource(proposal.impact.quote, valid, index)) {
            impact = clip(proposal.impact.text, MAX_SUMMARY);
        } else {
            rejections.push({
                subject: "impact",
                outcome: "dropped",
                reason: "impact needs a quote from a cited utterance",
            });
        }
    }

    // A status line or briefing that says the incident is resolved needs a
    // verified mitigation_result on the timeline. The meeting ending, or the
    // model inferring success, is not enough.
    let mitigationStatus = proposal.mitigationStatus
        ? clip(proposal.mitigationStatus, MAX_SUMMARY)
        : null;
    if (mitigationStatus && !hasMitigationResult && claimsResolution(mitigationStatus)) {
        rejections.push({
            subject: "mitigation status",
            outcome: "dropped",
            reason: "claims resolution but no mitigation result is on the timeline",
        });
        mitigationStatus = current?.mitigationStatus ?? null;
    }

    let briefing = clip(proposal.briefing, MAX_BRIEFING);
    if (!hasMitigationResult && claimsResolution(briefing)) {
        rejections.push({
            subject: "briefing",
            outcome: "dropped",
            reason: "claims resolution but no mitigation result is on the timeline",
        });
        briefing = current?.briefing ?? "No briefing yet.";
    }
    if (briefing === "") {
        briefing = current?.briefing ?? "No briefing yet.";
    }

    return {
        briefing,
        impact,
        mitigationStatus,
        openQuestions: proposal.openQuestions
            .map((question) => clip(question, MAX_SUMMARY))
            .filter((question) => question !== "")
            .slice(0, MAX_QUESTIONS),
        rootCause: guardRootCause(
            proposal.rootCause,
            current?.rootCause ?? null,
            index,
            rejections,
        ),
    };
}

const UNKNOWN_ROOT_CAUSE: RootCause = {
    status: "unknown",
    statement: null,
    evidence: [],
    quote: null,
};

/**
 * Root cause defaults to unknown.
 *   suspected  needs a statement, valid evidence and a verified quote, else unknown
 *   confirmed  additionally needs confirming language in the quote and no
 *              hedging in the quoted utterance, else suspected
 * A proposal of "unknown" with no evidence while the record already has a
 * suspected or confirmed cause is treated as the model omitting it, not as
 * the call retracting it; a retraction has to cite what was said.
 */
export function guardRootCause(
    proposed: SituationProposal["rootCause"],
    current: RootCause | null,
    index: Index,
    rejections: Rejection[],
): RootCause {
    const subject = "root cause";
    const { valid } = checkEvidence(proposed.evidence, index);

    if (proposed.status === "unknown") {
        if (valid.length === 0 && current && current.status !== "unknown") {
            return current;
        }
        return { ...UNKNOWN_ROOT_CAUSE, evidence: valid };
    }

    const statement = proposed.statement ? clip(proposed.statement, MAX_SUMMARY) : "";
    const source = quoteSource(proposed.quote, valid, index);
    if (statement === "" || valid.length === 0 || !source || !proposed.quote) {
        rejections.push({
            subject,
            outcome: "downgraded",
            reason: `"${proposed.status}" set to unknown: needs a statement, evidence and a quote from a cited utterance`,
        });
        if (current && current.status !== "unknown") {
            return current;
        }
        return UNKNOWN_ROOT_CAUSE;
    }

    const quote = clip(proposed.quote, MAX_QUOTE);
    if (proposed.status === "confirmed") {
        if (isHedged(source)) {
            rejections.push({
                subject,
                outcome: "downgraded",
                reason: `"confirmed" set to suspected: the quoted utterance (${source.id}) is hedged`,
            });
            return { status: "suspected", statement, evidence: valid, quote };
        }
        if (!containsAny(normalizeText(quote), CONFIRMING_PHRASES)) {
            rejections.push({
                subject,
                outcome: "downgraded",
                reason: '"confirmed" set to suspected: the quote does not say the cause was confirmed',
            });
            return { status: "suspected", statement, evidence: valid, quote };
        }
        return { status: "confirmed", statement, evidence: valid, quote };
    }
    return { status: "suspected", statement, evidence: valid, quote };
}

function union(a: string[], b: string[]): string[] {
    const result = [...a];
    for (const id of b) {
        if (!result.includes(id)) {
            result.push(id);
        }
    }
    return result;
}

/** Short, human-readable form of a rejection for the activity log. */
export function describeRejection(rejection: Rejection): string {
    return `${rejection.subject}: ${rejection.outcome} (${rejection.reason})`;
}
