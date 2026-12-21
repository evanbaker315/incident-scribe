import { describe, expect, it } from "vitest";
import type { Utterance } from "../../shared/domain";
import type { StoredSegment, StoredWord } from "../recall/normalize";
import { compareWords, conflictingDetail, textsMatch } from "./transcriptMatch";

const T0 = Date.parse("2026-03-04T10:00:00.000Z");
const WORD_SEC = 0.3; // each word takes 0.2 s, then a 0.1 s gap

/**
 * Shaped on live test L3 (Google Meet): one speaker said five lines over about
 * two minutes, with pauses of 4 s, 16.6 s, 3.4 s and 84.3 s. Live, they
 * arrived as five utterances; Recall's stored transcript returned them as ONE
 * segment of 51 words, from 4.7 s to about 129 s.
 */
const JORDAN = { id: "100", name: "Jordan Lee" };
const LINES = [
    "okay everyone this is the incident call for checkout errors",
    "error rate on the payments api is around 35 percent right now",
    "we think the new deploy lowered the connection pool size",
    "starting the rollback of the last deploy now please",
    "rollback completed and the error rate is back to normal",
];
const PAUSES = [4, 16.6, 3.4, 84.3];

interface Line {
    speaker: { id: string; name: string };
    text: string;
    words: StoredWord[];
}

/** Lays lines out on the recording clock, each word WORD_SEC long. */
function layout(
    speaker: { id: string; name: string },
    texts: string[],
    startSec: number,
    pauses: number[],
): Line[] {
    let t = startSec;
    return texts.map((text, i) => {
        const words = text.split(" ").map((word) => {
            const start = t;
            t += WORD_SEC;
            return {
                text: word,
                startedAt: new Date(T0 + start * 1000).toISOString(),
                startOffsetSec: round(start),
                endOffsetSec: round(start + WORD_SEC - 0.1),
            };
        });
        t += (pauses[i] ?? 0) - 0.1;
        return { speaker, text, words };
    });
}

function round(n: number): number {
    return Math.round(n * 1000) / 1000;
}

/** Recall's stored form: the speaker's lines merged into one segment. */
function merged(lines: Line[]): StoredSegment {
    return {
        participant: { ...lines[0].speaker, stableId: null, isHost: false },
        words: lines.flatMap((line) => line.words),
    };
}

/** The live form: one utterance per line. A small timing difference is expected. */
function liveUtterances(lines: Line[], skewSec = 0.2): Utterance[] {
    return lines.map((line, i) => ({
        id: `U${i + 1}`,
        incidentId: "inc1",
        seq: i + 1,
        participantId: line.speaker.id,
        speaker: line.speaker.name,
        text: line.text,
        startedAt: line.words[0].startedAt ?? "",
        startOffsetSec: (line.words[0].startOffsetSec ?? 0) + skewSec,
        endOffsetSec: (line.words.at(-1)?.endOffsetSec ?? 0) + skewSec,
        source: "live",
    }));
}

const CALL = layout(JORDAN, LINES, 4.7, PAUSES);

describe("compareWords on a merged stored segment (live test L3)", () => {
    it("finds nothing missing when every line arrived live", () => {
        const result = compareWords([merged(CALL)], liveUtterances(CALL));
        expect(result).toMatchObject({
            storedWords: 51,
            storedRuns: 5,
            missing: [],
            possibleDuplicates: 0,
        });
        expect(CALL[0].words[0].startOffsetSec).toBe(4.7);
        expect(CALL[4].words.at(-1)?.endOffsetSec).toBeCloseTo(127.8, 1);
    });

    it("recovers exactly the lines missing live, in spoken order, with their times and speaker", () => {
        const live = liveUtterances(CALL).filter((_, i) => i !== 2 && i !== 3);
        const result = compareWords([merged(CALL)], live);

        expect(result.possibleDuplicates).toBe(0);
        expect(result.missing.map((run) => run.text)).toEqual([LINES[2], LINES[3]]);
        result.missing.forEach((run, i) => {
            const line = CALL[i + 2];
            expect(run.speaker).toBe("Jordan Lee");
            expect(run.participantId).toBe("100");
            expect(run.startOffsetSec).toBe(line.words[0].startOffsetSec);
            expect(run.endOffsetSec).toBe(line.words.at(-1)?.endOffsetSec);
            expect(run.startedAt).toBe(line.words[0].startedAt);
        });
    });

    it("handles two speakers in separate, interleaved segments", () => {
        const alex = { id: "200", name: "Alex Kim" };
        const jordan = layout(JORDAN, [LINES[0], LINES[2]], 5, [20]);
        const alexLines = layout(alex, [LINES[1], LINES[3]], 12, [20]);
        const stored = [
            merged([jordan[0]]),
            merged([alexLines[0]]),
            merged([jordan[1]]),
            merged([alexLines[1]]),
        ];
        // Alex's second line never arrived.
        const live = [...liveUtterances(jordan), ...liveUtterances([alexLines[0]])];

        const result = compareWords(stored, live);
        expect(result.missing.map((run) => [run.speaker, run.text])).toEqual([
            ["Alex Kim", LINES[3]],
        ]);
        expect(result.possibleDuplicates).toBe(0);
    });

    it("never treats words as covered by another speaker's line", () => {
        const alex = { id: "200", name: "Alex Kim" };
        const asAlex = CALL.map((line) => ({ ...line, speaker: alex }));
        const result = compareWords([merged(asAlex)], liveUtterances(CALL));
        expect(result.missing).toHaveLength(5);
    });

    it("counts a short uncovered stretch as noise, not a line", () => {
        const withTail = layout(JORDAN, [LINES[0], "yeah okay"], 4.7, [5]);
        const result = compareWords([merged(withTail)], liveUtterances([withTail[0]]));
        expect(result.missing).toEqual([]);
        expect(result.possibleDuplicates).toBe(1);
    });

    it("recovers nothing from a speaker whose live lines cannot be placed in time", () => {
        const untimed = liveUtterances([CALL[0]]).map((u) => ({
            ...u,
            startOffsetSec: null,
            endOffsetSec: null,
        }));
        expect(compareWords([merged(CALL)], untimed).missing).toEqual([]);
    });
});

describe("text rules", () => {
    it("treats a negated line as a different line", () => {
        expect(textsMatch("the database is healthy", "the database is not healthy")).toBe(false);
        expect(conflictingDetail("the database is healthy", "the database isn't healthy")).toBe(
            "negation differs",
        );
    });

    it("treats a different number as a different line", () => {
        expect(textsMatch("error rate 35", "error rate 3.5")).toBe(false);
        expect(conflictingDetail("error rate 35", "error rate 3.5")).toBe("numbers differ");
    });

    it("treats a flipped consequential word as a different line", () => {
        expect(textsMatch("the rollback failed", "the rollback succeeded")).toBe(false);
        expect(textsMatch("the api is up", "the api is down")).toBe(false);
    });

    it("matches the same words with different case and punctuation", () => {
        expect(
            textsMatch("Rollback completed, error rate 2.", "rollback completed error rate 2"),
        ).toBe(true);
    });
});
