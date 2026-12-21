import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { Postmortem, TimelineEntry } from "../../shared/domain";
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

function draft(incidentId: string): Omit<Postmortem, "revision"> {
    return {
        incidentId,
        markdown: "# Draft",
        coversThroughSeq: 4,
        analysisRevision: 1,
        complete: true,
        incompleteReason: null,
        stale: false,
        model: "mock",
        generatedAt: new Date(NOW).toISOString(),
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

    it("saves an edit only on top of the latest revision, keeping its coverage", () => {
        const { store, incident } = setup();
        store.savePostmortem(draft(incident.id));
        store.markPostmortemStale(incident.id);

        const edited = store.saveEditedPostmortem(incident.id, "# Edited", 1);
        expect(edited.saved).toEqual({
            ...draft(incident.id),
            revision: 2,
            markdown: "# Edited",
            stale: true, // still built from the same call data
            source: "edited",
            basedOnRevision: 1,
            editedAt: new Date(NOW).toISOString(),
        });

        // Someone else's edit started from revision 1 too: refused, with the latest.
        const late = store.saveEditedPostmortem(incident.id, "# Other edit", 1);
        expect(late).toMatchObject({ saved: null, latest: { revision: 2 } });
        expect(store.listPostmortems(incident.id).map((p) => [p.revision, p.source])).toEqual([
            [1, "generated"],
            [2, "edited"],
        ]);
    });

    it("refuses a generated revision when an edit was saved after it started", () => {
        const { store, incident } = setup();
        store.savePostmortem(draft(incident.id));
        store.saveEditedPostmortem(incident.id, "# Edited", 1);

        // Started from revision 1, before the edit: discarded.
        expect(store.savePostmortemUnlessEdited(draft(incident.id), 1)).toBeNull();
        // Started from the edit itself (an explicit regenerate): saved on top.
        expect(store.savePostmortemUnlessEdited(draft(incident.id), 2)).toMatchObject({
            revision: 3,
            source: "generated",
            basedOnRevision: null,
        });
    });

    it("adds the provenance columns to a database created before editing existed", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scribe-migrate-"));
        const file = path.join(dir, "old.db");
        try {
            const old = new Database(file);
            old.exec(`CREATE TABLE postmortems (
                incident_id TEXT NOT NULL, revision INTEGER NOT NULL, markdown TEXT NOT NULL,
                covers_through_seq INTEGER NOT NULL, analysis_revision INTEGER NOT NULL,
                complete INTEGER NOT NULL, incomplete_reason TEXT, stale INTEGER NOT NULL DEFAULT 0,
                model TEXT NOT NULL, generated_at TEXT NOT NULL, PRIMARY KEY (incident_id, revision))`);
            old.prepare(
                "INSERT INTO postmortems VALUES ('inc_old', 1, '# Old', 3, 1, 1, NULL, 0, 'm', 't')",
            ).run();
            old.close();

            // Opening twice shows the migration applies once and is then a no-op.
            openDatabase(file).close();
            const store = new SqliteIncidentStore(openDatabase(file));
            expect(store.getLatestPostmortem("inc_old")).toMatchObject({
                markdown: "# Old",
                source: "generated",
                basedOnRevision: null,
                editedAt: null,
            });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it("reports a rejoin by the same participant ID or by the same signed-in user", () => {
        const { store, incident } = setup();
        const at = (sec: number) => new Date(NOW + sec * 1000).toISOString();
        const person = (id: string, stableId: string | null, sec: number) => ({
            id,
            stableId,
            name: id === "300" ? "Riley Chen" : "Evan Baker",
            isHost: false,
            isBot: false,
            at: at(sec),
        });

        expect(store.recordJoin(incident.id, person("200", "stable-evan", 0)).rejoined).toBe(false);
        // A repeat of the same join is not a change, and not a rejoin.
        expect(store.recordJoin(incident.id, person("200", "stable-evan", 1))).toMatchObject({
            changed: false,
            rejoined: false,
        });
        store.recordLeave(incident.id, person("200", "stable-evan", 60));
        // Meet kept the participant ID.
        expect(store.recordJoin(incident.id, person("200", "stable-evan", 90))).toMatchObject({
            changed: true,
            rejoined: true,
        });
        store.recordLeave(incident.id, person("200", "stable-evan", 120));
        // Meet issued a new ID; the stable ID still identifies the user.
        expect(store.recordJoin(incident.id, person("201", "stable-evan", 150)).rejoined).toBe(
            true,
        );
        // A guest with a new ID cannot be recognized.
        expect(store.recordJoin(incident.id, person("300", null, 180)).rejoined).toBe(false);
    });

    it("rejects a second bot request for the same incident", () => {
        const { store, incident } = setup();
        expect(store.beginBotRequest(incident.id)?.state).toBe("requesting");
        expect(store.beginBotRequest(incident.id)).toBeNull();
    });
});
