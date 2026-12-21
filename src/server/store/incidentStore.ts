import crypto from "node:crypto";
import type { IncidentSnapshot, ReconciliationSummary } from "../../shared/api";
import type {
    ActionItem,
    ActivityItem,
    AnalysisMode,
    AnalysisStatus,
    ChatMessage,
    Incident,
    IncidentMode,
    IncidentState,
    Participant,
    Postmortem,
    Severity,
    Situation,
    TimelineEntry,
    Utterance,
} from "../../shared/domain";
import { SUPERSEDED_BY_REBUILD } from "../incidents/chronology";
import type {
    AnalysisCommit,
    AnalysisHead,
    IncidentStore,
    PostmortemEditResult,
    RebuiltRecord,
} from "../incidents/ports";
import type { Db } from "./db";

/**
 * SQLite implementation of the IncidentStore port, plus the extra operations
 * that ingest, lifecycle and the HTTP API need.
 *
 * better-sqlite3 is synchronous, so each method runs to completion before any
 * other code in the process does. Multi-statement writes still use
 * transactions so a crash cannot leave half of one behind.
 */

export interface NewIncident {
    /** Optional fixed ID, e.g. for replay. A random one is generated otherwise. */
    id?: string;
    title: string;
    service: string | null;
    severity: Severity | null;
    meetingUrl: string | null;
    mode: IncidentMode;
    autoCatchup: boolean;
    analysisMode: AnalysisMode;
    /** Per-incident opt-in for Slack and Discord posts. Defaults to both off. */
    outputs?: { slack: boolean; discord: boolean };
    /** Recall-side retention. Defaults to "timed_24h". */
    retention?: IncidentRetention;
}

export interface NewUtterance {
    /** The webhook-id (or replay fixture ID) this utterance came from. */
    sourceId: string;
    participantId: string | null;
    speaker: string;
    text: string;
    startedAt: string;
    startOffsetSec: number | null;
    endOffsetSec: number | null;
    /** "recovered" for lines filled in from Recall's stored transcript. Defaults to "live". */
    source?: "live" | "recovered";
}

export interface ParticipantInput {
    id: string;
    stableId: string | null;
    name: string;
    isHost: boolean;
    isBot: boolean;
    at: string;
}

/** Whether a write changed anything, so callers only notify on real changes. */
export interface WriteResult<T> {
    value: T;
    changed: boolean;
}

export interface StoreOptions {
    /**
     * Current time in ms for an incident (null for app-wide records). Wired to
     * the incident's Scheduler so replayed incidents get simulated timestamps.
     */
    now?: (incidentId: string | null) => number;
}

/** How many activity items a snapshot includes. Older ones stay in the database. */
const SNAPSHOT_ACTIVITY_LIMIT = 200;

type IncidentRetention = NonNullable<Incident["retention"]>;

export class SqliteIncidentStore implements IncidentStore {
    private readonly now: (incidentId: string | null) => number;

    constructor(
        private readonly db: Db,
        options: StoreOptions = {},
    ) {
        this.now = options.now ?? (() => Date.now());
    }

    // -----------------------------------------------------------------------
    // Incidents
    // -----------------------------------------------------------------------

    createIncident(input: NewIncident): Incident {
        const id = input.id ?? `inc_${crypto.randomBytes(5).toString("hex")}`;
        this.db
            .prepare(
                `INSERT INTO incidents (id, title, service, severity, meeting_url, mode, state,
                    auto_catchup, analysis_mode, retention, created_at, post_to_slack, post_to_discord)
                 VALUES (?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                id,
                input.title,
                input.service,
                input.severity,
                input.meetingUrl,
                input.mode,
                input.autoCatchup ? 1 : 0,
                input.analysisMode,
                input.retention ?? "timed_24h",
                this.isoNow(id),
                input.outputs?.slack ? 1 : 0,
                input.outputs?.discord ? 1 : 0,
            );
        return this.requireIncident(id);
    }

    getIncident(id: string): Incident | null {
        const row = this.db.prepare("SELECT * FROM incidents WHERE id = ?").get(id) as
            IncidentRow | undefined;
        return row ? toIncident(row) : null;
    }

    /** Newest first. */
    listIncidents(): Incident[] {
        const rows = this.db
            .prepare("SELECT * FROM incidents ORDER BY created_at DESC, rowid DESC")
            .all() as IncidentRow[];
        return rows.map(toIncident);
    }

    listIncidentsInState(state: IncidentState): Incident[] {
        const rows = this.db
            .prepare("SELECT * FROM incidents WHERE state = ? ORDER BY created_at")
            .all(state) as IncidentRow[];
        return rows.map(toIncident);
    }

    findIncidentByBotId(botId: string): Incident | null {
        const row = this.db.prepare("SELECT * FROM incidents WHERE bot_id = ?").get(botId) as
            IncidentRow | undefined;
        return row ? toIncident(row) : null;
    }

    /**
     * Deletes the incident, everything derived from it (cascade), and the raw
     * webhook events that carried its transcript.
     */
    deleteIncident(id: string): boolean {
        return this.db.transaction(() => {
            const incident = this.getIncident(id);
            if (!incident) return false;
            this.db
                .prepare("DELETE FROM webhook_events WHERE incident_id = ? OR bot_id = ?")
                .run(id, incident.botId ?? "");
            this.db.prepare("DELETE FROM incidents WHERE id = ?").run(id);
            return true;
        })();
    }

    updateIncident(id: string, patch: Partial<Omit<Incident, "id">>): Incident {
        const sets: string[] = [];
        const values: unknown[] = [];
        for (const [key, value] of Object.entries(patch)) {
            if (value === undefined) continue;
            if (key === "outputs") {
                const outputs = value as NonNullable<Incident["outputs"]>;
                sets.push("post_to_slack = ?", "post_to_discord = ?");
                values.push(outputs.slack ? 1 : 0, outputs.discord ? 1 : 0);
                continue;
            }
            const column = INCIDENT_COLUMNS[key as keyof typeof INCIDENT_COLUMNS];
            if (!column) throw new Error(`updateIncident: unknown field ${key}`);
            sets.push(`${column} = ?`);
            values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
        }
        if (sets.length > 0) {
            const result = this.db
                .prepare(`UPDATE incidents SET ${sets.join(", ")} WHERE id = ?`)
                .run(...values, id);
            if (result.changes === 0) throw new Error(`Incident ${id} not found`);
        }
        return this.requireIncident(id);
    }

    /**
     * Compare-and-set from `created` to `requesting`. Returns null when the
     * incident is not in a state that allows a bot request, which is how a
     * second start (double click, retry) is rejected.
     */
    beginBotRequest(id: string): Incident | null {
        const result = this.db
            .prepare(
                `UPDATE incidents SET state = 'requesting', state_detail = 'Asking Recall for a bot'
                 WHERE id = ? AND state = 'created' AND bot_id IS NULL`,
            )
            .run(id);
        return result.changes === 1 ? this.requireIncident(id) : null;
    }

    /** Remembers which bot belongs to the incident. Webhooks are matched by this. */
    setBotId(id: string, botId: string): Incident {
        this.db.prepare("UPDATE incidents SET bot_id = ? WHERE id = ?").run(botId, id);
        return this.requireIncident(id);
    }

    /** updated_at of the newest Recall bot status applied to this incident. */
    getRecallStatusAt(id: string): string | null {
        const row = this.db
            .prepare("SELECT recall_status_at FROM incidents WHERE id = ?")
            .get(id) as { recall_status_at: string | null } | undefined;
        return row?.recall_status_at ?? null;
    }

    setRecallStatusAt(id: string, updatedAt: string): void {
        this.db
            .prepare("UPDATE incidents SET recall_status_at = ? WHERE id = ?")
            .run(updatedAt, id);
    }

    // -----------------------------------------------------------------------
    // Transcript
    // -----------------------------------------------------------------------

    /**
     * Stores a finalized utterance with the next seq for the incident. A second
     * call with the same sourceId returns the existing utterance with
     * changed=false, so redelivered webhooks are harmless.
     */
    addUtterance(incidentId: string, input: NewUtterance): WriteResult<Utterance> {
        return this.db.transaction(() => {
            const existing = this.db
                .prepare("SELECT * FROM utterances WHERE source_id = ?")
                .get(input.sourceId) as UtteranceRow | undefined;
            if (existing) return { value: toUtterance(existing), changed: false };

            const { next } = this.db
                .prepare(
                    "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM utterances WHERE incident_id = ?",
                )
                .get(incidentId) as { next: number };
            this.db
                .prepare(
                    `INSERT INTO utterances (incident_id, seq, source_id, participant_id, speaker, text,
                        started_at, start_offset_sec, end_offset_sec, source)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    incidentId,
                    next,
                    input.sourceId,
                    input.participantId,
                    input.speaker,
                    input.text,
                    input.startedAt,
                    input.startOffsetSec,
                    input.endOffsetSec,
                    input.source ?? "live",
                );
            const row = this.db
                .prepare("SELECT * FROM utterances WHERE incident_id = ? AND seq = ?")
                .get(incidentId, next) as UtteranceRow;
            return { value: toUtterance(row), changed: true };
        })();
    }

    /**
     * Stores a line recovered from Recall's stored transcript after the call.
     * It gets the next seq (a new ID); existing utterance IDs never change.
     * Returns null when this source ID was already stored.
     */
    addRecoveredUtterance(
        incidentId: string,
        input: Omit<NewUtterance, "source">,
    ): Utterance | null {
        const { value, changed } = this.addUtterance(incidentId, { ...input, source: "recovered" });
        return changed ? value : null;
    }

    listUtterances(incidentId: string, afterSeq = 0): Utterance[] {
        const rows = this.db
            .prepare("SELECT * FROM utterances WHERE incident_id = ? AND seq > ? ORDER BY seq")
            .all(incidentId, afterSeq) as UtteranceRow[];
        return rows.map(toUtterance);
    }

    // -----------------------------------------------------------------------
    // Participants
    // -----------------------------------------------------------------------

    /** changed=false when the participant was already present (a repeat of the same join). */
    /**
     * changed=false when the participant was already present (a repeat of the
     * same join). rejoined=true when this person was in the call before: Meet
     * sometimes keeps the participant ID on a rejoin and sometimes issues a new
     * one, so a returning ID and a known stable ID both count.
     */
    recordJoin(
        incidentId: string,
        input: ParticipantInput,
    ): WriteResult<Participant> & { rejoined: boolean } {
        return this.db.transaction(() => {
            const existing = this.getParticipant(incidentId, input.id);
            if (existing && existing.leftAt === null) {
                this.db
                    .prepare(
                        "UPDATE participants SET name = ?, is_host = ? WHERE incident_id = ? AND id = ?",
                    )
                    .run(input.name, input.isHost ? 1 : 0, incidentId, input.id);
                return {
                    value: this.requireParticipant(incidentId, input.id),
                    changed: false,
                    rejoined: false,
                };
            }
            const sameUserEarlier =
                input.stableId !== null &&
                this.db
                    .prepare(
                        "SELECT 1 FROM participants WHERE incident_id = ? AND stable_id = ? AND id != ?",
                    )
                    .get(incidentId, input.stableId, input.id) !== undefined;
            const rejoined = existing !== null || sameUserEarlier;
            this.db
                .prepare(
                    `INSERT INTO participants (incident_id, id, stable_id, name, is_host, is_bot, joined_at, left_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
                     ON CONFLICT (incident_id, id) DO UPDATE SET
                        name = excluded.name, is_host = excluded.is_host,
                        joined_at = excluded.joined_at, left_at = NULL`,
                )
                .run(
                    incidentId,
                    input.id,
                    input.stableId,
                    input.name,
                    input.isHost ? 1 : 0,
                    input.isBot ? 1 : 0,
                    input.at,
                );
            return {
                value: this.requireParticipant(incidentId, input.id),
                changed: true,
                rejoined,
            };
        })();
    }

    /**
     * changed=false when the participant had already left. A leave for someone
     * whose join was never received is stored with joinedAt = leftAt.
     */
    recordLeave(incidentId: string, input: ParticipantInput): WriteResult<Participant> {
        return this.db.transaction(() => {
            const existing = this.getParticipant(incidentId, input.id);
            if (existing?.leftAt) return { value: existing, changed: false };
            if (existing) {
                this.db
                    .prepare("UPDATE participants SET left_at = ? WHERE incident_id = ? AND id = ?")
                    .run(input.at, incidentId, input.id);
            } else {
                this.db
                    .prepare(
                        `INSERT INTO participants (incident_id, id, stable_id, name, is_host, is_bot, joined_at, left_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    )
                    .run(
                        incidentId,
                        input.id,
                        input.stableId,
                        input.name,
                        input.isHost ? 1 : 0,
                        input.isBot ? 1 : 0,
                        input.at,
                        input.at,
                    );
            }
            return { value: this.requireParticipant(incidentId, input.id), changed: true };
        })();
    }

    /** Name or host changes. Ignored for participants we have never seen join. */
    recordUpdate(incidentId: string, input: ParticipantInput): WriteResult<Participant | null> {
        const result = this.db
            .prepare(
                "UPDATE participants SET name = ?, is_host = ? WHERE incident_id = ? AND id = ?",
            )
            .run(input.name, input.isHost ? 1 : 0, incidentId, input.id);
        return {
            value: this.getParticipant(incidentId, input.id),
            changed: result.changes > 0,
        };
    }

    listParticipants(incidentId: string): Participant[] {
        const rows = this.db
            .prepare("SELECT * FROM participants WHERE incident_id = ? ORDER BY joined_at, rowid")
            .all(incidentId) as ParticipantRow[];
        return rows.map(toParticipant);
    }

    // -----------------------------------------------------------------------
    // Analysis results (written by the analyzer through commitAnalysis)
    // -----------------------------------------------------------------------

    listTimeline(incidentId: string): TimelineEntry[] {
        const rows = this.db
            .prepare("SELECT * FROM timeline_entries WHERE incident_id = ? ORDER BY rowid")
            .all(incidentId) as TimelineRow[];
        return rows.map(toTimelineEntry);
    }

    /**
     * Current action items. Items retired by a rebuild after transcript
     * recovery stay in the table as history and are left out unless asked for.
     */
    listActions(incidentId: string, options: { includeSuperseded?: boolean } = {}): ActionItem[] {
        const rows = this.db
            .prepare(
                `SELECT * FROM action_items WHERE incident_id = ?
                    ${options.includeSuperseded ? "" : "AND superseded_by IS NULL"} ORDER BY rowid`,
            )
            .all(incidentId) as ActionRow[];
        return rows.map(toActionItem);
    }

    recordIdFloor(incidentId: string): { timeline: number; action: number } {
        const max = (table: string) =>
            (
                this.db
                    .prepare(
                        `SELECT COALESCE(MAX(CAST(SUBSTR(id, 2) AS INTEGER)), 0) AS n FROM ${table} WHERE incident_id = ?`,
                    )
                    .get(incidentId) as { n: number }
            ).n;
        return { timeline: max("timeline_entries"), action: max("action_items") };
    }

    getSituation(incidentId: string): Situation | null {
        const row = this.db
            .prepare("SELECT * FROM situations WHERE incident_id = ?")
            .get(incidentId) as SituationRow | undefined;
        return row ? toSituation(row) : null;
    }

    getAnalysisStatus(incidentId: string): AnalysisStatus {
        const row = this.db
            .prepare(
                `SELECT analysis_cursor_seq, analysis_revision, analysis_error,
                    (SELECT COALESCE(MAX(seq), 0) FROM utterances WHERE incident_id = incidents.id) AS last_seq
                 FROM incidents WHERE id = ?`,
            )
            .get(incidentId) as
            | {
                  analysis_cursor_seq: number;
                  analysis_revision: number;
                  analysis_error: string | null;
                  last_seq: number;
              }
            | undefined;
        if (!row) return { cursorSeq: 0, lastSeq: 0, revision: 0, error: null };
        return {
            cursorSeq: row.analysis_cursor_seq,
            lastSeq: row.last_seq,
            revision: row.analysis_revision,
            error: row.analysis_error,
        };
    }

    commitAnalysis(incidentId: string, commit: AnalysisCommit): AnalysisStatus {
        this.db.transaction(() => {
            const upsertTimeline = this.db.prepare(
                `INSERT INTO timeline_entries (incident_id, id, kind, summary, hypothesis_status, speaker,
                    occurred_at, evidence, quote, superseded_by, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (incident_id, id) DO UPDATE SET
                    kind = excluded.kind, summary = excluded.summary,
                    hypothesis_status = excluded.hypothesis_status, speaker = excluded.speaker,
                    occurred_at = excluded.occurred_at, evidence = excluded.evidence,
                    quote = excluded.quote, superseded_by = excluded.superseded_by,
                    updated_at = excluded.updated_at`,
            );
            for (const entry of commit.timeline) {
                upsertTimeline.run(
                    incidentId,
                    entry.id,
                    entry.kind,
                    entry.summary,
                    entry.hypothesisStatus,
                    entry.speaker,
                    entry.occurredAt,
                    JSON.stringify(entry.evidence),
                    entry.quote,
                    entry.supersededBy,
                    entry.createdAt,
                    entry.updatedAt,
                );
            }

            const upsertAction = this.db.prepare(
                `INSERT INTO action_items (incident_id, id, description, owner, status, evidence, quote,
                    created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (incident_id, id) DO UPDATE SET
                    description = excluded.description, owner = excluded.owner,
                    status = excluded.status, evidence = excluded.evidence,
                    quote = excluded.quote, updated_at = excluded.updated_at`,
            );
            for (const action of commit.actions) {
                upsertAction.run(
                    incidentId,
                    action.id,
                    action.description,
                    action.owner,
                    action.status,
                    JSON.stringify(action.evidence),
                    action.quote,
                    action.createdAt,
                    action.updatedAt,
                );
            }

            if (commit.situation) {
                const s = commit.situation;
                this.db
                    .prepare(
                        `INSERT INTO situations (incident_id, briefing, impact, mitigation_status,
                            open_questions, root_cause, updated_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT (incident_id) DO UPDATE SET
                            briefing = excluded.briefing, impact = excluded.impact,
                            mitigation_status = excluded.mitigation_status,
                            open_questions = excluded.open_questions,
                            root_cause = excluded.root_cause, updated_at = excluded.updated_at`,
                    )
                    .run(
                        incidentId,
                        s.briefing,
                        s.impact,
                        s.mitigationStatus,
                        JSON.stringify(s.openQuestions),
                        JSON.stringify(s.rootCause),
                        s.updatedAt,
                    );
            }

            this.db
                .prepare(
                    `UPDATE incidents SET analysis_cursor_seq = ?,
                        analysis_revision = analysis_revision + 1, analysis_error = NULL
                     WHERE id = ?`,
                )
                .run(commit.cursorSeq, incidentId);

            if (commit.batch) this.insertAnalysisBatch(incidentId, commit.batch);
        })();
        return this.getAnalysisStatus(incidentId);
    }

    replaceAnalysis(
        incidentId: string,
        rebuilt: RebuiltRecord,
        expected: AnalysisHead,
    ): AnalysisStatus | null {
        return this.db.transaction(() => {
            const status = this.getAnalysisStatus(incidentId);
            const { count } = this.db
                .prepare("SELECT COUNT(*) AS count FROM utterances WHERE incident_id = ?")
                .get(incidentId) as { count: number };
            if (
                status.lastSeq !== expected.lastSeq ||
                count !== expected.utteranceCount ||
                status.revision !== expected.revision
            ) {
                return null;
            }
            const now = this.isoNow(incidentId);
            for (const table of ["timeline_entries", "action_items"]) {
                this.db
                    .prepare(
                        `UPDATE ${table} SET superseded_by = ?, updated_at = ?
                         WHERE incident_id = ? AND superseded_by IS NULL`,
                    )
                    .run(SUPERSEDED_BY_REBUILD, now, incidentId);
            }
            if (!rebuilt.situation) {
                this.db.prepare("DELETE FROM situations WHERE incident_id = ?").run(incidentId);
            }
            // The rebuilt rows have new IDs, so these are inserts.
            const updated = this.commitAnalysis(incidentId, rebuilt);
            for (const batch of rebuilt.batches ?? []) {
                this.insertAnalysisBatch(incidentId, { kind: "rebuild", ...batch });
            }
            return updated;
        })();
    }

    /** Records a committed batch with the revision it just produced. Runs inside commitAnalysis or replaceAnalysis. */
    private insertAnalysisBatch(
        incidentId: string,
        batch: NonNullable<AnalysisCommit["batch"]>,
    ): void {
        this.db
            .prepare(
                `INSERT INTO analysis_batches (incident_id, batch, kind, analysis_revision,
                    utterance_ids, model_call_id, created_at)
                 SELECT ?, COALESCE(MAX(batch), 0) + 1, ?,
                    (SELECT analysis_revision FROM incidents WHERE id = ?), ?, ?, ?
                 FROM analysis_batches WHERE incident_id = ?`,
            )
            .run(
                incidentId,
                batch.kind,
                incidentId,
                JSON.stringify(batch.utteranceIds),
                batch.modelCallId,
                this.isoNow(incidentId),
                incidentId,
            );
    }

    recordAnalysisError(incidentId: string, message: string): AnalysisStatus {
        this.db
            .prepare("UPDATE incidents SET analysis_error = ? WHERE id = ?")
            .run(message, incidentId);
        return this.getAnalysisStatus(incidentId);
    }

    // -----------------------------------------------------------------------
    // Transcript reconciliation result
    // -----------------------------------------------------------------------

    getReconciliation(incidentId: string): ReconciliationSummary | null {
        const row = this.db
            .prepare("SELECT reconciliation FROM incidents WHERE id = ?")
            .get(incidentId) as { reconciliation: string | null } | undefined;
        return row?.reconciliation
            ? (JSON.parse(row.reconciliation) as ReconciliationSummary)
            : null;
    }

    saveReconciliation(incidentId: string, summary: ReconciliationSummary): void {
        this.db
            .prepare("UPDATE incidents SET reconciliation = ? WHERE id = ?")
            .run(JSON.stringify(summary), incidentId);
    }

    listIncidentsWithReconciliationRunning(): string[] {
        const rows = this.db
            .prepare(
                "SELECT id FROM incidents WHERE json_extract(reconciliation, '$.status') = 'running'",
            )
            .all() as { id: string }[];
        return rows.map((row) => row.id);
    }

    /** Lines filled in from Recall's stored transcript, oldest first. */
    listRecoveredUtterances(incidentId: string): Utterance[] {
        const rows = this.db
            .prepare(
                "SELECT * FROM utterances WHERE incident_id = ? AND source = 'recovered' ORDER BY seq",
            )
            .all(incidentId) as UtteranceRow[];
        return rows.map(toUtterance);
    }

    // -----------------------------------------------------------------------
    // Meeting chat
    // -----------------------------------------------------------------------

    addChatMessage(message: Omit<ChatMessage, "id">): ChatMessage {
        return this.insertChat(message, null);
    }

    /** Stores a message typed in the meeting. Idempotent on the source webhook-id. */
    addInboundChat(sourceId: string, message: Omit<ChatMessage, "id">): WriteResult<ChatMessage> {
        return this.db.transaction(() => {
            const existing = this.db
                .prepare("SELECT * FROM chat_messages WHERE source_id = ?")
                .get(sourceId) as ChatRow | undefined;
            if (existing) return { value: toChatMessage(existing), changed: false };
            return { value: this.insertChat(message, sourceId), changed: true };
        })();
    }

    updateChatMessage(
        id: string,
        patch: Partial<Pick<ChatMessage, "status" | "error">>,
    ): ChatMessage {
        const current = this.db.prepare("SELECT * FROM chat_messages WHERE id = ?").get(id) as
            ChatRow | undefined;
        if (!current) throw new Error(`Chat message ${id} not found`);
        this.db
            .prepare("UPDATE chat_messages SET status = ?, error = ? WHERE id = ?")
            .run(
                patch.status ?? current.status,
                patch.error !== undefined ? patch.error : current.error,
                id,
            );
        return toChatMessage(
            this.db.prepare("SELECT * FROM chat_messages WHERE id = ?").get(id) as ChatRow,
        );
    }

    /** Oldest first. */
    listChat(incidentId: string): ChatMessage[] {
        const rows = this.db
            .prepare("SELECT * FROM chat_messages WHERE incident_id = ? ORDER BY created_at, rowid")
            .all(incidentId) as ChatRow[];
        return rows.map(toChatMessage);
    }

    // -----------------------------------------------------------------------
    // Postmortems
    // -----------------------------------------------------------------------

    savePostmortem(postmortem: Omit<Postmortem, "revision">): Postmortem {
        return this.db.transaction(() => this.insertPostmortem(postmortem))();
    }

    // better-sqlite3 transactions are synchronous, so nothing else can save a
    // revision between the check and the insert below.
    savePostmortemUnlessEdited(
        postmortem: Omit<Postmortem, "revision">,
        startedFromRevision: number | null,
    ): Postmortem | null {
        return this.db.transaction(() => {
            const editedSince = this.db
                .prepare(
                    `SELECT 1 FROM postmortems
                     WHERE incident_id = ? AND source = 'edited' AND revision > ? LIMIT 1`,
                )
                .get(postmortem.incidentId, startedFromRevision ?? 0);
            if (editedSince) return null;
            return this.insertPostmortem({ ...postmortem, source: "generated" });
        })();
    }

    saveEditedPostmortem(
        incidentId: string,
        markdown: string,
        basedOnRevision: number,
    ): PostmortemEditResult {
        return this.db.transaction((): PostmortemEditResult => {
            const latest = this.getLatestPostmortem(incidentId);
            if (!latest || latest.revision !== basedOnRevision) return { saved: null, latest };
            return {
                saved: this.insertPostmortem(
                    editedRevision(latest, markdown, this.isoNow(incidentId)),
                ),
            };
        })();
    }

    /** Every revision, generated and edited, oldest first. */
    listPostmortems(incidentId: string): Postmortem[] {
        const rows = this.db
            .prepare("SELECT * FROM postmortems WHERE incident_id = ? ORDER BY revision")
            .all(incidentId) as PostmortemRow[];
        return rows.map(toPostmortem);
    }

    getLatestPostmortem(incidentId: string): Postmortem | null {
        const row = this.db
            .prepare(
                "SELECT * FROM postmortems WHERE incident_id = ? ORDER BY revision DESC LIMIT 1",
            )
            .get(incidentId) as PostmortemRow | undefined;
        return row ? toPostmortem(row) : null;
    }

    markPostmortemStale(incidentId: string): Postmortem | null {
        const latest = this.getLatestPostmortem(incidentId);
        if (!latest) return null;
        this.db
            .prepare("UPDATE postmortems SET stale = 1 WHERE incident_id = ? AND revision = ?")
            .run(incidentId, latest.revision);
        return { ...latest, stale: true };
    }

    /** Call inside a transaction: the next revision number is read, then used. */
    private insertPostmortem(postmortem: Omit<Postmortem, "revision">): Postmortem {
        const { next } = this.db
            .prepare(
                "SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM postmortems WHERE incident_id = ?",
            )
            .get(postmortem.incidentId) as { next: number };
        this.db
            .prepare(
                `INSERT INTO postmortems (incident_id, revision, markdown, covers_through_seq,
                    analysis_revision, complete, incomplete_reason, stale, model, generated_at,
                    source, based_on_revision, edited_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                postmortem.incidentId,
                next,
                postmortem.markdown,
                postmortem.coversThroughSeq,
                postmortem.analysisRevision,
                postmortem.complete ? 1 : 0,
                postmortem.incompleteReason,
                postmortem.stale ? 1 : 0,
                postmortem.model,
                postmortem.generatedAt,
                postmortem.source ?? "generated",
                postmortem.basedOnRevision ?? null,
                postmortem.editedAt ?? null,
            );
        return this.getLatestPostmortem(postmortem.incidentId) as Postmortem;
    }

    // -----------------------------------------------------------------------
    // Activity
    // -----------------------------------------------------------------------

    addActivity(item: Omit<ActivityItem, "id" | "createdAt">): ActivityItem {
        const result = this.db
            .prepare(
                "INSERT INTO activity (incident_id, level, source, message, created_at) VALUES (?, ?, ?, ?, ?)",
            )
            .run(
                item.incidentId,
                item.level,
                item.source,
                item.message,
                this.isoNow(item.incidentId),
            );
        const row = this.db
            .prepare("SELECT * FROM activity WHERE id = ?")
            .get(result.lastInsertRowid) as ActivityRow;
        return toActivityItem(row);
    }

    /** The most recent items for an incident, oldest first. */
    listActivity(incidentId: string, limit = SNAPSHOT_ACTIVITY_LIMIT): ActivityItem[] {
        const rows = this.db
            .prepare(
                `SELECT * FROM (SELECT * FROM activity WHERE incident_id = ? ORDER BY id DESC LIMIT ?)
                 ORDER BY id`,
            )
            .all(incidentId, limit) as ActivityRow[];
        return rows.map(toActivityItem);
    }

    // -----------------------------------------------------------------------
    // Snapshot
    // -----------------------------------------------------------------------

    /** Everything the dashboard needs to render one incident, read in one transaction. */
    getSnapshot(incidentId: string): IncidentSnapshot | null {
        return this.db.transaction(() => {
            const incident = this.getIncident(incidentId);
            if (!incident) return null;
            return {
                incident,
                participants: this.listParticipants(incidentId),
                utterances: this.listUtterances(incidentId),
                timeline: this.listTimeline(incidentId),
                actions: this.listActions(incidentId),
                situation: this.getSituation(incidentId),
                chat: this.listChat(incidentId),
                postmortem: this.getLatestPostmortem(incidentId),
                activity: this.listActivity(incidentId),
                analysis: this.getAnalysisStatus(incidentId),
                reconciliation: this.getReconciliation(incidentId),
            };
        })();
    }

    // -----------------------------------------------------------------------

    private insertChat(message: Omit<ChatMessage, "id">, sourceId: string | null): ChatMessage {
        const id = crypto.randomUUID();
        this.db
            .prepare(
                `INSERT INTO chat_messages (id, incident_id, source_id, direction, kind, sender, recipients,
                    text, status, error, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                id,
                message.incidentId,
                sourceId,
                message.direction,
                message.kind,
                message.sender,
                message.recipients,
                message.text,
                message.status,
                message.error,
                message.createdAt,
            );
        return { id, ...message };
    }

    private getParticipant(incidentId: string, id: string): Participant | null {
        const row = this.db
            .prepare("SELECT * FROM participants WHERE incident_id = ? AND id = ?")
            .get(incidentId, id) as ParticipantRow | undefined;
        return row ? toParticipant(row) : null;
    }

    private requireParticipant(incidentId: string, id: string): Participant {
        const participant = this.getParticipant(incidentId, id);
        if (!participant) throw new Error(`Participant ${id} not found`);
        return participant;
    }

    private requireIncident(id: string): Incident {
        const incident = this.getIncident(id);
        if (!incident) throw new Error(`Incident ${id} not found`);
        return incident;
    }

    private isoNow(incidentId: string | null): string {
        return new Date(this.now(incidentId)).toISOString();
    }
}

// ---------------------------------------------------------------------------
// Row types and mapping between snake_case columns and the domain types
// ---------------------------------------------------------------------------

// `outputs` spans two columns (post_to_slack, post_to_discord) and is
// handled in updateIncident.
const INCIDENT_COLUMNS: Record<keyof Omit<Incident, "id" | "outputs">, string> = {
    title: "title",
    service: "service",
    severity: "severity",
    meetingUrl: "meeting_url",
    mode: "mode",
    state: "state",
    stateDetail: "state_detail",
    botId: "bot_id",
    autoCatchup: "auto_catchup",
    analysisMode: "analysis_mode",
    retention: "retention",
    createdAt: "created_at",
    recordingStartedAt: "recording_started_at",
    endedAt: "ended_at",
};

interface IncidentRow {
    id: string;
    title: string;
    service: string | null;
    severity: Severity | null;
    meeting_url: string | null;
    mode: IncidentMode;
    state: IncidentState;
    state_detail: string | null;
    bot_id: string | null;
    auto_catchup: number;
    analysis_mode: AnalysisMode;
    retention: IncidentRetention;
    created_at: string;
    recording_started_at: string | null;
    ended_at: string | null;
    post_to_slack: number;
    post_to_discord: number;
}

function toIncident(row: IncidentRow): Incident {
    return {
        id: row.id,
        title: row.title,
        service: row.service,
        severity: row.severity,
        meetingUrl: row.meeting_url,
        mode: row.mode,
        state: row.state,
        stateDetail: row.state_detail,
        botId: row.bot_id,
        autoCatchup: row.auto_catchup === 1,
        analysisMode: row.analysis_mode,
        retention: row.retention,
        createdAt: row.created_at,
        recordingStartedAt: row.recording_started_at,
        endedAt: row.ended_at,
        outputs: { slack: row.post_to_slack === 1, discord: row.post_to_discord === 1 },
    };
}

interface UtteranceRow {
    incident_id: string;
    seq: number;
    participant_id: string | null;
    speaker: string;
    text: string;
    started_at: string;
    start_offset_sec: number | null;
    end_offset_sec: number | null;
    source: "live" | "recovered";
}

function toUtterance(row: UtteranceRow): Utterance {
    return {
        id: `U${row.seq}`,
        incidentId: row.incident_id,
        seq: row.seq,
        participantId: row.participant_id,
        speaker: row.speaker,
        text: row.text,
        startedAt: row.started_at,
        startOffsetSec: row.start_offset_sec,
        endOffsetSec: row.end_offset_sec,
        source: row.source,
    };
}

interface ParticipantRow {
    incident_id: string;
    id: string;
    stable_id: string | null;
    name: string;
    is_host: number;
    is_bot: number;
    joined_at: string;
    left_at: string | null;
}

function toParticipant(row: ParticipantRow): Participant {
    return {
        id: row.id,
        stableId: row.stable_id,
        incidentId: row.incident_id,
        name: row.name,
        isHost: row.is_host === 1,
        isBot: row.is_bot === 1,
        joinedAt: row.joined_at,
        leftAt: row.left_at,
    };
}

interface TimelineRow {
    incident_id: string;
    id: string;
    kind: TimelineEntry["kind"];
    summary: string;
    hypothesis_status: TimelineEntry["hypothesisStatus"];
    speaker: string | null;
    occurred_at: string;
    evidence: string;
    quote: string | null;
    superseded_by: string | null;
    created_at: string;
    updated_at: string;
}

function toTimelineEntry(row: TimelineRow): TimelineEntry {
    return {
        id: row.id,
        incidentId: row.incident_id,
        kind: row.kind,
        summary: row.summary,
        hypothesisStatus: row.hypothesis_status,
        speaker: row.speaker,
        occurredAt: row.occurred_at,
        evidence: JSON.parse(row.evidence) as string[],
        quote: row.quote,
        supersededBy: row.superseded_by,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

interface ActionRow {
    incident_id: string;
    id: string;
    description: string;
    owner: string | null;
    status: ActionItem["status"];
    evidence: string;
    quote: string | null;
    created_at: string;
    updated_at: string;
}

function toActionItem(row: ActionRow): ActionItem {
    return {
        id: row.id,
        incidentId: row.incident_id,
        description: row.description,
        owner: row.owner,
        status: row.status,
        evidence: JSON.parse(row.evidence) as string[],
        quote: row.quote,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

interface SituationRow {
    incident_id: string;
    briefing: string;
    impact: string | null;
    mitigation_status: string | null;
    open_questions: string;
    root_cause: string;
    updated_at: string;
}

function toSituation(row: SituationRow): Situation {
    return {
        incidentId: row.incident_id,
        briefing: row.briefing,
        impact: row.impact,
        mitigationStatus: row.mitigation_status,
        openQuestions: JSON.parse(row.open_questions) as string[],
        rootCause: JSON.parse(row.root_cause) as Situation["rootCause"],
        updatedAt: row.updated_at,
    };
}

interface ChatRow {
    id: string;
    incident_id: string;
    direction: ChatMessage["direction"];
    kind: ChatMessage["kind"];
    sender: string | null;
    recipients: string | null;
    text: string;
    status: ChatMessage["status"];
    error: string | null;
    created_at: string;
}

function toChatMessage(row: ChatRow): ChatMessage {
    return {
        id: row.id,
        incidentId: row.incident_id,
        direction: row.direction,
        kind: row.kind,
        sender: row.sender,
        recipients: row.recipients,
        text: row.text,
        status: row.status,
        error: row.error,
        createdAt: row.created_at,
    };
}

interface PostmortemRow {
    incident_id: string;
    revision: number;
    markdown: string;
    covers_through_seq: number;
    analysis_revision: number;
    complete: number;
    incomplete_reason: string | null;
    stale: number;
    model: string;
    generated_at: string;
    source: "generated" | "edited";
    based_on_revision: number | null;
    edited_at: string | null;
}

function toPostmortem(row: PostmortemRow): Postmortem {
    return {
        incidentId: row.incident_id,
        revision: row.revision,
        markdown: row.markdown,
        coversThroughSeq: row.covers_through_seq,
        analysisRevision: row.analysis_revision,
        complete: row.complete === 1,
        incompleteReason: row.incomplete_reason,
        stale: row.stale === 1,
        model: row.model,
        generatedAt: row.generated_at,
        source: row.source,
        basedOnRevision: row.based_on_revision,
        editedAt: row.edited_at,
    };
}

/**
 * A person's edit of `base`. It keeps the base's coverage, completeness and
 * staleness: the words changed, the call data behind them did not, so
 * "newer call data is available" stays true across an edit. `model` and
 * `generatedAt` still describe the draft the edit started from.
 */
export function editedRevision(
    base: Postmortem,
    markdown: string,
    editedAt: string,
): Omit<Postmortem, "revision"> {
    return {
        ...base,
        markdown,
        source: "edited",
        basedOnRevision: base.revision,
        editedAt,
    };
}

interface ActivityRow {
    id: number;
    incident_id: string | null;
    level: ActivityItem["level"];
    source: ActivityItem["source"];
    message: string;
    created_at: string;
}

function toActivityItem(row: ActivityRow): ActivityItem {
    return {
        id: row.id,
        incidentId: row.incident_id,
        level: row.level,
        source: row.source,
        message: row.message,
        createdAt: row.created_at,
    };
}
