import type { Utterance } from "../../shared/domain";

/**
 * Transcript lines in the order they were said. Utterance seq is arrival
 * order, and a line recovered after the call arrives last although it was
 * said earlier. Mirrors compareSpoken in src/server/incidents/chronology.ts.
 */
export function inSpokenOrder(utterances: Utterance[]): Utterance[] {
    return [...utterances].sort((a, b) => {
        if (a.startOffsetSec !== null && b.startOffsetSec !== null) {
            if (a.startOffsetSec !== b.startOffsetSec) return a.startOffsetSec - b.startOffsetSec;
        } else {
            const at = Date.parse(a.startedAt);
            const bt = Date.parse(b.startedAt);
            if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
        }
        return a.seq - b.seq;
    });
}
