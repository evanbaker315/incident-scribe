import type { Utterance } from "../../shared/domain";
import { normalizeText } from "./guards";

/**
 * Decides which lines of Recall's stored transcript the app never captured.
 *
 * The rule is conservative: a stored segment is recovered only when it
 * matches no utterance already stored AND no stored utterance from the same
 * speaker overlaps it in time. A missing line is a smaller harm than a
 * duplicated one, because a duplicate can repeat a claim in the record.
 *
 *   captured            same speaker, start within ±1.5 s, similar text with
 *                       no conflicting detail: the app already has it
 *   possible_duplicate  not a match, but the same speaker was talking at that
 *                       moment: skipped and counted, never inserted
 *   missing             nothing from that speaker around that time: recovered
 *
 * "Similar" is token overlap on normalized text (≥ 0.6). Two texts never
 * match when they differ in negation, in any number, or in a word that flips
 * the meaning of an incident claim, however similar the rest is: "the
 * database is healthy" and "the database is not healthy" are different lines.
 */

/** A stored-transcript segment in the app's terms (see recall/normalize.ts). */
export interface SegmentToMatch {
    participantId: string | null;
    speaker: string;
    text: string;
    startedAt: string | null;
    startOffsetSec: number | null;
    endOffsetSec: number | null;
}

export type SegmentVerdict = "captured" | "possible_duplicate" | "missing";

export const MATCH_WINDOW_SEC = 1.5;
export const MIN_SIMILARITY = 0.6;

/** Seconds per word, to estimate where a line ends when no end time is known. */
const SECONDS_PER_WORD = 0.4;

const NEGATIONS = new Set([
    "not",
    "no",
    "never",
    "nt",
    "isnt",
    "arent",
    "wasnt",
    "werent",
    "dont",
    "doesnt",
    "didnt",
    "cant",
    "cannot",
    "couldnt",
    "wont",
    "wouldnt",
    "shouldnt",
    "hasnt",
    "havent",
    "hadnt",
    "aint",
]);

/** Words that turn one incident claim into its opposite. */
const CONSEQUENTIAL = new Set([
    "confirmed",
    "ruled",
    "healthy",
    "unhealthy",
    "up",
    "down",
    "failed",
    "succeeded",
]);

export function classifySegment(segment: SegmentToMatch, stored: Utterance[]): SegmentVerdict {
    const candidates = stored.filter((u) => sameSpeaker(segment, u));
    for (const utterance of candidates) {
        const gap = startGapSec(segment, utterance);
        if (gap !== null && gap <= MATCH_WINDOW_SEC && textsMatch(segment.text, utterance.text)) {
            return "captured";
        }
    }
    return candidates.some((u) => overlaps(segment, u)) ? "possible_duplicate" : "missing";
}

/** The same participant ID when both have one, otherwise the same display name. */
export function sameSpeaker(segment: SegmentToMatch, utterance: Utterance): boolean {
    const known = (id: string | null) => id !== null && id !== "unknown";
    if (known(segment.participantId) && known(utterance.participantId)) {
        return segment.participantId === utterance.participantId;
    }
    return normalizeText(segment.speaker) === normalizeText(utterance.speaker);
}

/** Similar enough, and no detail that changes the meaning differs. */
export function textsMatch(a: string, b: string): boolean {
    return conflictingDetail(a, b) === null && similarity(a, b) >= MIN_SIMILARITY;
}

/** Why two texts must not be treated as the same line, or null. */
export function conflictingDetail(a: string, b: string): string | null {
    if (numbers(a) !== numbers(b)) return "numbers differ";
    const left = tokens(a);
    const right = tokens(b);
    const count = (list: string[], set: Set<string>) => list.filter((t) => set.has(t)).sort();
    if (count(left, NEGATIONS).length !== count(right, NEGATIONS).length) {
        return "negation differs";
    }
    if (count(left, CONSEQUENTIAL).join(" ") !== count(right, CONSEQUENTIAL).join(" ")) {
        return "a consequential word differs";
    }
    return null;
}

/** Token overlap (Jaccard) on normalized text. */
export function similarity(a: string, b: string): number {
    const left = new Set(tokens(a));
    const right = new Set(tokens(b));
    if (left.size === 0 && right.size === 0) return 1;
    let shared = 0;
    for (const token of left) if (right.has(token)) shared++;
    return shared / (left.size + right.size - shared);
}

function tokens(text: string): string[] {
    return normalizeText(text).split(" ").filter(Boolean);
}

/**
 * Numbers as written, before normalization splits "3.5" into "3" and "5", so
 * "error rate 35" and "error rate 3.5" differ.
 */
function numbers(text: string): string {
    return (text.match(/\d+(?:[.,:]\d+)*/g) ?? [])
        .map((n) => n.replace(/,(?=\d{3}\b)/g, ""))
        .join(" ");
}

interface Span {
    start: number;
    end: number;
}

/**
 * Both on Recall's recording clock when both have offsets, otherwise both on
 * the wall clock. null when the two cannot be placed on the same clock.
 */
function spans(segment: SegmentToMatch, utterance: Utterance): [Span, Span] | null {
    const estimate = (start: number, end: number | null, text: string): Span => ({
        start,
        end: end ?? start + tokens(text).length * SECONDS_PER_WORD,
    });
    if (segment.startOffsetSec !== null && utterance.startOffsetSec !== null) {
        return [
            estimate(segment.startOffsetSec, segment.endOffsetSec, segment.text),
            estimate(utterance.startOffsetSec, utterance.endOffsetSec, utterance.text),
        ];
    }
    const segmentStart = segment.startedAt ? Date.parse(segment.startedAt) / 1000 : NaN;
    const utteranceStart = Date.parse(utterance.startedAt) / 1000;
    if (!Number.isFinite(segmentStart) || !Number.isFinite(utteranceStart)) return null;
    const length = (start: number | null, end: number | null) =>
        start !== null && end !== null ? end - start : null;
    const segmentLength = length(segment.startOffsetSec, segment.endOffsetSec);
    const utteranceLength = length(utterance.startOffsetSec, utterance.endOffsetSec);
    return [
        estimate(
            segmentStart,
            segmentLength === null ? null : segmentStart + segmentLength,
            segment.text,
        ),
        estimate(
            utteranceStart,
            utteranceLength === null ? null : utteranceStart + utteranceLength,
            utterance.text,
        ),
    ];
}

function startGapSec(segment: SegmentToMatch, utterance: Utterance): number | null {
    const placed = spans(segment, utterance);
    return placed ? Math.abs(placed[0].start - placed[1].start) : null;
}

/** Overlapping in time, or starting within the match window. Unknown timing counts as overlap. */
function overlaps(segment: SegmentToMatch, utterance: Utterance): boolean {
    const placed = spans(segment, utterance);
    if (!placed) return true;
    const [a, b] = placed;
    return (a.start < b.end && b.start < a.end) || Math.abs(a.start - b.start) <= MATCH_WINDOW_SEC;
}
