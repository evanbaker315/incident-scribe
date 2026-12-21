import type { Utterance } from "../../shared/domain";
import type { StoredSegment, StoredWord } from "../recall/normalize";
import { normalizeText } from "./guards";

/**
 * Decides which parts of Recall's stored transcript the app never captured.
 *
 * Recall's stored transcript merges a speaker's consecutive turns into one
 * segment, even across pauses of a minute or more, so whole segments cannot
 * be compared with live utterances. The comparison is done word by word:
 *
 *   1. Every stored word has a speaker and a start and end on the recording
 *      clock, the same clock live utterances' offsets use.
 *   2. A word is covered when a live utterance from the same speaker spans its
 *      midpoint, give or take COVER_SLACK_SEC.
 *   3. Consecutive uncovered words from one speaker form a run, split at
 *      pauses of RUN_PAUSE_SEC or more. A run of at least MIN_RUN_WORDS words
 *      is a missing line; a shorter one is noise (a word the live transcript
 *      placed slightly differently) and is only counted.
 *   4. A missing line that still overlaps a live utterance from the same
 *      speaker is skipped and counted as a possible duplicate, never inserted.
 *
 * The rules are deliberately conservative: a missed recovery is a smaller
 * harm than a duplicated line, because a duplicate can repeat a claim in the
 * record. textsMatch() and conflictingDetail() keep the text rules from the
 * same review (negation, numbers, consequential words) for comparing two
 * lines' wording.
 */

export const COVER_SLACK_SEC = 0.75;
export const RUN_PAUSE_SEC = 1.5;
export const MIN_RUN_WORDS = 3;
export const MIN_SIMILARITY = 0.6;

/** A stretch of stored speech from one speaker. */
export interface SpeechRun {
    participantId: string;
    speaker: string;
    words: StoredWord[];
    text: string;
    /** Wall clock of the first word, when Recall gave one. */
    startedAt: string | null;
    startOffsetSec: number;
    endOffsetSec: number;
    /** Where it starts in the download ("segment:word"), a stable ID for the run. */
    position: string;
}

export interface WordComparison {
    /** Stored words that could be placed on the recording clock. */
    storedWords: number;
    /** The stored transcript as speech runs (one speaker, split at pauses). */
    storedRuns: number;
    /** Runs the live transcript is missing, in the order they were said. */
    missing: SpeechRun[];
    /** Runs not inserted: too short to be a line, or overlapping a live utterance. */
    possibleDuplicates: number;
}

type TimedWord = StoredWord & { startOffsetSec: number };

interface PlacedWord {
    word: TimedWord;
    segment: StoredSegment;
    position: string;
}

export function compareWords(segments: StoredSegment[], live: Utterance[]): WordComparison {
    const placed: PlacedWord[] = segments.flatMap((segment, s) =>
        segment.words.flatMap((word, w) =>
            word.startOffsetSec === null
                ? []
                : [{ word: word as TimedWord, segment, position: `${s}:${w}` }],
        ),
    );

    const uncovered = (item: PlacedWord) =>
        !live.some((u) => covers(u, item.segment, midpoint(item.word)));

    const missing: SpeechRun[] = [];
    let possibleDuplicates = 0;
    for (const run of runsOf(placed, uncovered)) {
        if (run.words.length < MIN_RUN_WORDS || overlapsLine(run, live)) possibleDuplicates++;
        else missing.push(run);
    }
    missing.sort((a, b) => a.startOffsetSec - b.startOffsetSec);
    return {
        storedWords: placed.length,
        storedRuns: runsOf(placed, () => true).length,
        missing,
        possibleDuplicates,
    };
}

/**
 * Whether a stored run overlaps, in time, any of these utterances from the
 * same speaker. One person cannot say two things at once, so an overlap means
 * the run is (at least partly) already in the transcript. An utterance that
 * cannot be placed in time overlaps everything its speaker said.
 */
export function overlapsLine(
    run: Pick<SpeechRun, "participantId" | "speaker" | "startOffsetSec" | "endOffsetSec">,
    utterances: Utterance[],
): boolean {
    return utterances.some((u) => {
        if (!sameSpeaker(run.participantId, run.speaker, u)) return false;
        const span = liveSpan(u);
        return span === null || (run.startOffsetSec < span.end && span.start < run.endOffsetSec);
    });
}

/** A finalized live line, before it is stored. */
export interface LiveLine {
    participantId: string | null;
    speaker: string;
    text: string;
    startOffsetSec: number | null;
    endOffsetSec: number | null;
}

/**
 * The recovered utterance a late live line duplicates, or null.
 *
 * Recall's real-time retries and its stored transcript arrive independently,
 * so a line can be recovered after the call and then still arrive live. The
 * recovered copy is kept (citations may already point at it) and the live
 * one is dropped. Matching is by time when the live line has offsets, and by
 * wording (textsMatch) when it does not.
 */
export function recoveredCopyOf(line: LiveLine, recovered: Utterance[]): Utterance | null {
    for (const utterance of recovered) {
        if (utterance.source !== "recovered") continue;
        if (!sameSpeaker(line.participantId, line.speaker, utterance)) continue;
        const span = liveSpan(utterance);
        if (line.startOffsetSec !== null && span !== null) {
            const start = line.startOffsetSec;
            const end = line.endOffsetSec ?? start;
            if (start < span.end + COVER_SLACK_SEC && span.start - COVER_SLACK_SEC < end) {
                return utterance;
            }
        } else if (textsMatch(line.text, utterance.text)) {
            return utterance;
        }
    }
    return null;
}

/**
 * Consecutive included words from one speaker, split at pauses of
 * RUN_PAUSE_SEC or more and at any word that is not included. Words are
 * taken in download order (each segment is one speaker).
 */
function runsOf(items: PlacedWord[], include: (item: PlacedWord) => boolean): SpeechRun[] {
    const runs: SpeechRun[] = [];
    let current: SpeechRun | null = null;
    let previous: PlacedWord | null = null;
    for (const item of items) {
        if (!include(item)) {
            current = null;
            previous = null;
            continue;
        }
        const { word, segment } = item;
        const continues =
            current !== null &&
            previous !== null &&
            previous.segment.participant.id === segment.participant.id &&
            previous.segment.participant.name === segment.participant.name &&
            word.startOffsetSec - end(previous.word) < RUN_PAUSE_SEC;
        if (current === null || !continues) {
            current = {
                participantId: segment.participant.id,
                speaker: segment.participant.name,
                words: [],
                text: "",
                startedAt: word.startedAt,
                startOffsetSec: word.startOffsetSec,
                endOffsetSec: end(word),
                position: item.position,
            };
            runs.push(current);
        }
        current.words.push(word);
        current.text = current.words.map((w) => w.text).join(" ");
        current.endOffsetSec = end(word);
        previous = item;
    }
    return runs;
}

function end(word: TimedWord): number {
    return word.endOffsetSec ?? word.startOffsetSec;
}

function midpoint(word: TimedWord): number {
    return (word.startOffsetSec + end(word)) / 2;
}

/** The live utterance's span on the recording clock, or null if it has no offsets. */
function liveSpan(utterance: Utterance): { start: number; end: number } | null {
    if (utterance.startOffsetSec === null) return null;
    const words = normalizeText(utterance.text).split(" ").filter(Boolean).length;
    return {
        start: utterance.startOffsetSec,
        end: utterance.endOffsetSec ?? utterance.startOffsetSec + words * 0.4,
    };
}

function covers(utterance: Utterance, segment: StoredSegment, at: number): boolean {
    if (!sameSpeaker(segment.participant.id, segment.participant.name, utterance)) return false;
    const span = liveSpan(utterance);
    // A live line that cannot be placed in time covers every word of its
    // speaker: nothing from that speaker can be shown to be missing.
    if (!span) return true;
    return at >= span.start - COVER_SLACK_SEC && at <= span.end + COVER_SLACK_SEC;
}

/** The same participant ID when both have one, otherwise the same display name. */
export function sameSpeaker(
    participantId: string | null,
    name: string,
    utterance: Utterance,
): boolean {
    const known = (id: string | null) => id !== null && id !== "unknown";
    if (known(participantId) && known(utterance.participantId)) {
        return participantId === utterance.participantId;
    }
    return normalizeText(name) === normalizeText(utterance.speaker);
}

// ---------------------------------------------------------------------------
// Text rules (section 10 note 9): two lines never count as the same line when
// they differ in negation, in any number, or in a word that flips the meaning
// of an incident claim, however similar the rest is.
// ---------------------------------------------------------------------------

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

/** Similar enough, and no detail that changes the meaning differs. */
export function textsMatch(a: string, b: string): boolean {
    return conflictingDetail(a, b) === null && similarity(a, b) >= MIN_SIMILARITY;
}

/** Why two texts must not be treated as the same line, or null. */
export function conflictingDetail(a: string, b: string): string | null {
    if (numbers(a) !== numbers(b)) return "numbers differ";
    const left = tokens(a);
    const right = tokens(b);
    const pick = (list: string[], set: Set<string>) => list.filter((t) => set.has(t)).sort();
    if (pick(left, NEGATIONS).length !== pick(right, NEGATIONS).length) {
        return "negation differs";
    }
    if (pick(left, CONSEQUENTIAL).join(" ") !== pick(right, CONSEQUENTIAL).join(" ")) {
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
