import type { ActionItem, Situation, TimelineEntry, Utterance } from "../../shared/domain";
import { compareSpoken } from "./chronology";
import type { AnalysisCommit } from "./ports";
import type { GuardResult } from "./guards";

/**
 * Applies changes that passed the guards to the current record and returns
 * the rows to store. Pure: the caller passes the time in (from the incident's
 * Scheduler) so replay produces identical records every run.
 *
 * Nothing is deleted. A changed summary creates a new entry and marks the old
 * one `supersededBy`, so the record keeps the history of what was believed
 * when.
 */

export interface ReduceInput {
    incidentId: string;
    /** seq of the last utterance in the analyzed batch. */
    cursorSeq: number;
    /** ISO time from the scheduler. */
    now: string;
    accepted: GuardResult;
    timeline: TimelineEntry[];
    actions: ActionItem[];
    utterances: Utterance[];
    /**
     * Highest T and A numbers ever used, including rows a rebuild retired, so
     * new IDs never reuse an old one (see IncidentReader.recordIdFloor).
     */
    idFloor?: { timeline: number; action: number };
}

export function reduceAnalysis(input: ReduceInput): AnalysisCommit {
    const byId = new Map(input.utterances.map((u) => [u.id, u]));
    const timelineById = new Map(input.timeline.map((entry) => [entry.id, entry]));
    const actionsById = new Map(input.actions.map((action) => [action.id, action]));
    const changedTimeline = new Map<string, TimelineEntry>();
    const changedActions = new Map<string, ActionItem>();

    let nextT =
        Math.max(
            maxNumber(
                input.timeline.map((entry) => entry.id),
                "T",
            ),
            input.idFloor?.timeline ?? 0,
        ) + 1;
    let nextA =
        Math.max(
            maxNumber(
                input.actions.map((action) => action.id),
                "A",
            ),
            input.idFloor?.action ?? 0,
        ) + 1;

    // Earliest by when it was said: a recovered line has a later seq than
    // lines spoken after it.
    const earliest = (evidence: string[]): Utterance | undefined =>
        evidence
            .map((id) => byId.get(id))
            .filter((u): u is Utterance => u !== undefined)
            .sort(compareSpoken)[0];

    for (const change of input.accepted.timeline) {
        if (change.op === "add") {
            const first = earliest(change.evidence);
            const id = `T${nextT++}`;
            changedTimeline.set(id, {
                id,
                incidentId: input.incidentId,
                kind: change.kind,
                summary: change.summary,
                hypothesisStatus: change.hypothesisStatus,
                speaker:
                    resolveSpeaker(change.speaker, change.evidence, byId) ?? first?.speaker ?? null,
                occurredAt: first?.startedAt ?? input.now,
                evidence: change.evidence,
                quote: change.quote,
                supersededBy: null,
                createdAt: input.now,
                updatedAt: input.now,
            });
            continue;
        }

        const existing = changedTimeline.get(change.id) ?? timelineById.get(change.id);
        if (!existing) {
            // The guards only pass IDs that exist, so this is a programming error.
            continue;
        }

        if (change.op === "status") {
            changedTimeline.set(existing.id, {
                ...existing,
                hypothesisStatus: change.hypothesisStatus,
                evidence: change.evidence,
                quote: change.quote,
                updatedAt: input.now,
            });
            continue;
        }

        // supersede: the replacement keeps the original's time and speaker,
        // because it describes the same moment with a better summary.
        const id = `T${nextT++}`;
        changedTimeline.set(id, {
            ...existing,
            id,
            summary: change.summary,
            hypothesisStatus: change.hypothesisStatus,
            evidence: change.evidence,
            quote: change.quote,
            supersededBy: null,
            createdAt: input.now,
            updatedAt: input.now,
        });
        changedTimeline.set(existing.id, { ...existing, supersededBy: id, updatedAt: input.now });
    }

    for (const change of input.accepted.actions) {
        if (change.op === "add") {
            const id = `A${nextA++}`;
            changedActions.set(id, {
                id,
                incidentId: input.incidentId,
                description: change.description,
                owner: displayName(change.owner),
                status: change.status,
                evidence: change.evidence,
                quote: change.quote,
                createdAt: input.now,
                updatedAt: input.now,
            });
            continue;
        }
        const existing = changedActions.get(change.id) ?? actionsById.get(change.id);
        if (!existing) {
            continue;
        }
        changedActions.set(existing.id, {
            ...existing,
            owner: displayName(change.owner) ?? existing.owner,
            status: change.status ?? existing.status,
            evidence: change.evidence,
            quote: change.quote,
            updatedAt: input.now,
        });
    }

    const proposed = input.accepted.situation;
    const situation: Situation | null = proposed
        ? {
              incidentId: input.incidentId,
              briefing: proposed.briefing,
              impact: proposed.impact,
              mitigationStatus: proposed.mitigationStatus,
              openQuestions: proposed.openQuestions,
              rootCause: proposed.rootCause,
              updatedAt: input.now,
          }
        : null;

    return {
        cursorSeq: input.cursorSeq,
        timeline: [...changedTimeline.values()],
        actions: [...changedActions.values()],
        situation,
    };
}

/**
 * The model's speaker label is only used when it matches who actually said
 * one of the cited utterances; otherwise the reducer uses the transcript's
 * own speaker name for the earliest cited utterance.
 */
function resolveSpeaker(
    proposed: string | null,
    evidence: string[],
    byId: Map<string, Utterance>,
): string | null {
    if (!proposed) {
        return null;
    }
    const wanted = proposed.trim().toLowerCase();
    for (const id of evidence) {
        const utterance = byId.get(id);
        if (!utterance) {
            continue;
        }
        const speaker = utterance.speaker.toLowerCase();
        const base = speaker.replace(/\(.*?\)/g, "").trim();
        if (speaker === wanted || base === wanted || base.split(" ")[0] === wanted) {
            return utterance.speaker;
        }
    }
    return null;
}

function maxNumber(ids: string[], prefix: string): number {
    let max = 0;
    for (const id of ids) {
        if (id.startsWith(prefix)) {
            const n = Number.parseInt(id.slice(prefix.length), 10);
            if (Number.isFinite(n) && n > max) {
                max = n;
            }
        }
    }
    return max;
}

/**
 * Real-time transcripts are lowercase, so an owner the model could only take
 * from the transcript ("sam") would otherwise be shown in lowercase.
 * Participant names from the meeting keep their own capitalization.
 */
function displayName(name: string | null): string | null {
    if (!name || name !== name.toLowerCase()) return name;
    return name.replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
}
