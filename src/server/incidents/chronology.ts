import type { Utterance } from "../../shared/domain";

/**
 * When things were said, as opposed to when they arrived.
 *
 * Utterance seq is arrival order. Live utterances arrive in roughly the order
 * they were spoken, but a line recovered after the call (source "recovered")
 * gets the next seq even though it was said earlier. Display and the
 * post-recovery rebuild therefore order by speech time.
 */

/**
 * Orders by speech start: Recall's relative offset when both have one (same
 * clock for every line of the recording), else the wall-clock start, then seq.
 */
export function compareSpoken(a: Utterance, b: Utterance): number {
    if (a.startOffsetSec !== null && b.startOffsetSec !== null) {
        if (a.startOffsetSec !== b.startOffsetSec) return a.startOffsetSec - b.startOffsetSec;
    } else {
        const at = Date.parse(a.startedAt);
        const bt = Date.parse(b.startedAt);
        if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
    }
    return a.seq - b.seq;
}

export function inSpokenOrder(utterances: Utterance[]): Utterance[] {
    return [...utterances].sort(compareSpoken);
}

/**
 * `supersededBy` value for timeline entries and action items replaced when
 * the record was rebuilt after transcript recovery, rather than by one
 * specific newer entry. They are kept as history.
 */
export const SUPERSEDED_BY_REBUILD = "rebuild";
