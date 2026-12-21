import { describe, expect, it } from "vitest";
import type { Utterance } from "../../shared/domain";
import {
    classifySegment,
    conflictingDetail,
    textsMatch,
    type SegmentToMatch,
} from "./transcriptMatch";

const T0 = Date.parse("2026-03-04T10:00:00.000Z");

function stored(
    seq: number,
    participantId: string,
    speaker: string,
    text: string,
    offsetSec: number,
): Utterance {
    return {
        id: `U${seq}`,
        incidentId: "inc1",
        seq,
        participantId,
        speaker,
        text,
        startedAt: new Date(T0 + offsetSec * 1000).toISOString(),
        startOffsetSec: offsetSec,
        endOffsetSec: offsetSec + 2,
        source: "live",
    };
}

function segment(
    participantId: string,
    speaker: string,
    text: string,
    offsetSec: number,
): SegmentToMatch {
    return {
        participantId,
        speaker,
        text,
        startedAt: new Date(T0 + offsetSec * 1000).toISOString(),
        startOffsetSec: offsetSec,
        endOffsetSec: offsetSec + 2,
    };
}

describe("textsMatch", () => {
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

describe("classifySegment", () => {
    const live = [
        stored(1, "100", "Alex", "the database is healthy", 10),
        stored(2, "200", "Sam", "starting the rollback now", 20),
    ];

    it("recognizes a line the app already captured", () => {
        expect(classifySegment(segment("100", "Alex", "the database is healthy", 10.8), live)).toBe(
            "captured",
        );
    });

    it("never recovers a contradicting line over a captured one; counts it as a possible duplicate", () => {
        expect(
            classifySegment(segment("100", "Alex", "the database is not healthy", 10), live),
        ).toBe("possible_duplicate");
        expect(
            classifySegment(segment("200", "Sam", "error rate 35", 20.5), [
                stored(3, "200", "Sam", "error rate 3.5", 20),
            ]),
        ).toBe("possible_duplicate");
    });

    it("recovers identical text from a different speaker", () => {
        expect(classifySegment(segment("200", "Sam", "the database is healthy", 10), live)).toBe(
            "missing",
        );
    });

    it("recovers a line nobody else from that speaker overlaps", () => {
        expect(
            classifySegment(segment("100", "Alex", "error rate is back to normal", 40), live),
        ).toBe("missing");
    });

    it("skips a line it cannot place in time when the speaker has other lines", () => {
        const untimed = { ...segment("100", "Alex", "something else", 40), startedAt: null };
        expect(
            classifySegment({ ...untimed, startOffsetSec: null, endOffsetSec: null }, live),
        ).toBe("possible_duplicate");
    });
});
