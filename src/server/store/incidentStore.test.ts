import { describe, expect, it } from "vitest";
import type { TimelineEntry } from "../../shared/domain";
import { openDatabase } from "./db";
import { SqliteIncidentStore } from "./incidentStore";

const NOW = Date.parse("2026-03-04T10:00:00.000Z");

function setup() {
    const store = new SqliteIncidentStore(openDatabase(":memory:"), { now: () => NOW });
    const incident = store.createIncident({
        title: "Checkout errors",
        service: null,
        severity: null,
        meetingUrl: null,
        mode: "replay",
        autoCatchup: true,
        analysisMode: "mock",
    });
    return { store, incident };
}

function entry(id: string, summary: string): TimelineEntry {
    return {
        id,
        incidentId: "ignored",
        kind: "hypothesis",
        summary,
        hypothesisStatus: "open",
        speaker: "Alex Rivera",
        occurredAt: new Date(NOW).toISOString(),
        evidence: ["U1"],
        quote: null,
        supersededBy: null,
        createdAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
    };
}

describe("SqliteIncidentStore", () => {
    it("commits analysis atomically: upserts rows, moves the cursor, bumps the revision", () => {
        const { store, incident } = setup();
        store.recordAnalysisError(incident.id, "model timed out");

        const first = store.commitAnalysis(incident.id, {
            cursorSeq: 3,
            timeline: [entry("T1", "pool exhaustion suspected")],
            actions: [],
            situation: null,
        });
        expect(first).toEqual({ cursorSeq: 3, lastSeq: 0, revision: 1, error: null });

        store.commitAnalysis(incident.id, {
            cursorSeq: 5,
            timeline: [entry("T1", "pool exhaustion ruled out"), entry("T2", "deploy suspected")],
            actions: [],
            situation: null,
        });
        expect(store.listTimeline(incident.id).map((e) => [e.id, e.summary, e.incidentId])).toEqual(
            [
                ["T1", "pool exhaustion ruled out", incident.id],
                ["T2", "deploy suspected", incident.id],
            ],
        );
        expect(store.getAnalysisStatus(incident.id).revision).toBe(2);
    });

    it("numbers postmortem revisions per incident and returns the latest", () => {
        const { store, incident } = setup();
        const draft = {
            incidentId: incident.id,
            markdown: "# Draft",
            coversThroughSeq: 4,
            analysisRevision: 1,
            complete: true,
            incompleteReason: null,
            stale: false,
            model: "mock",
            generatedAt: new Date(NOW).toISOString(),
        };
        expect(store.savePostmortem(draft).revision).toBe(1);
        expect(store.markPostmortemStale(incident.id)?.stale).toBe(true);
        expect(store.savePostmortem({ ...draft, markdown: "# Second" }).revision).toBe(2);

        const latest = store.getLatestPostmortem(incident.id);
        expect(latest).toMatchObject({ revision: 2, markdown: "# Second", stale: false });
    });

    it("rejects a second bot request for the same incident", () => {
        const { store, incident } = setup();
        expect(store.beginBotRequest(incident.id)?.state).toBe("requesting");
        expect(store.beginBotRequest(incident.id)).toBeNull();
    });
});
