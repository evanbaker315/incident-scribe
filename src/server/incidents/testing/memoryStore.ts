import type {
    ActionItem,
    ActivityItem,
    AnalysisStatus,
    ChatMessage,
    Incident,
    Participant,
    Postmortem,
    Situation,
    TimelineEntry,
    Utterance,
} from "../../../shared/domain";
import type { ReconciliationSummary } from "../../../shared/api";
import { editedRevision } from "../../store/incidentStore";
import { SUPERSEDED_BY_REBUILD } from "../chronology";
import type {
    AnalysisCommit,
    AnalysisHead,
    IncidentStore,
    PostmortemEditResult,
    RebuiltRecord,
} from "../ports";

/**
 * An in-memory IncidentStore for tests. It follows the same contract as the
 * SQLite store (commitAnalysis is all-or-nothing, the cursor only moves on
 * success, revisions count up) but makes no attempt at durability.
 *
 * Seeding helpers (addIncident, addUtterance, addParticipant) are not part of
 * the IncidentStore interface; ingest owns those writes in the real app.
 */
export class MemoryIncidentStore implements IncidentStore {
    readonly incidents = new Map<string, Incident>();
    readonly utterances = new Map<string, Utterance[]>();
    readonly participants = new Map<string, Participant[]>();
    readonly timeline = new Map<string, TimelineEntry[]>();
    readonly actions = new Map<string, ActionItem[]>();
    readonly situations = new Map<string, Situation>();
    readonly chat = new Map<string, ChatMessage[]>();
    readonly postmortems = new Map<string, Postmortem[]>();
    readonly activity: ActivityItem[] = [];
    /** Action items retired by a rebuild (kept as history, hidden from listActions). */
    readonly retiredActions = new Map<string, ActionItem[]>();
    readonly reconciliations = new Map<string, ReconciliationSummary>();
    readonly analysis = new Map<
        string,
        { cursorSeq: number; revision: number; error: string | null }
    >();
    private nextChatId = 1;
    private nextActivityId = 1;

    constructor(private readonly now: () => string = () => "2026-01-01T00:00:00.000Z") {}

    // -- seeding -----------------------------------------------------------

    addIncident(patch: Partial<Incident> & { id: string }): Incident {
        const incident: Incident = {
            title: "Payments API errors",
            service: "payments-api",
            severity: null,
            meetingUrl: null,
            mode: "replay",
            state: "recording",
            stateDetail: null,
            botId: null,
            autoCatchup: false,
            analysisMode: "mock",
            createdAt: this.now(),
            recordingStartedAt: this.now(),
            endedAt: null,
            ...patch,
        };
        this.incidents.set(incident.id, incident);
        return incident;
    }

    /** Appends an utterance with the next seq and ID ("U1", "U2", ...). */
    addUtterance(
        incidentId: string,
        speaker: string,
        text: string,
        startedAt: string = this.now(),
        extra: Partial<
            Pick<Utterance, "participantId" | "startOffsetSec" | "endOffsetSec" | "source">
        > = {},
    ): Utterance {
        const list = this.utterances.get(incidentId) ?? [];
        const seq = list.length + 1;
        const utterance: Utterance = {
            id: `U${seq}`,
            incidentId,
            seq,
            participantId: null,
            speaker,
            text,
            startedAt,
            startOffsetSec: null,
            endOffsetSec: null,
            ...extra,
        };
        list.push(utterance);
        this.utterances.set(incidentId, list);
        return utterance;
    }

    /** Same contract as the SQLite store: null if the source ID was already stored. */
    private readonly recoveredSources = new Set<string>();
    addRecoveredUtterance(
        incidentId: string,
        input: {
            sourceId: string;
            participantId: string | null;
            speaker: string;
            text: string;
            startedAt: string;
            startOffsetSec: number | null;
            endOffsetSec: number | null;
        },
    ): Utterance | null {
        if (this.recoveredSources.has(input.sourceId)) return null;
        this.recoveredSources.add(input.sourceId);
        return this.addUtterance(incidentId, input.speaker, input.text, input.startedAt, {
            participantId: input.participantId,
            startOffsetSec: input.startOffsetSec,
            endOffsetSec: input.endOffsetSec,
            source: "recovered",
        });
    }

    getReconciliation(incidentId: string): ReconciliationSummary | null {
        return this.reconciliations.get(incidentId) ?? null;
    }

    listIncidentsWithReconciliationRunning(): string[] {
        return [...this.reconciliations]
            .filter(([, summary]) => summary.status === "running")
            .map(([incidentId]) => incidentId);
    }

    saveReconciliation(incidentId: string, summary: ReconciliationSummary): void {
        this.reconciliations.set(incidentId, summary);
    }

    addParticipant(incidentId: string, name: string): Participant {
        const list = this.participants.get(incidentId) ?? [];
        const participant: Participant = {
            id: `P${list.length + 1}`,
            incidentId,
            name,
            isHost: false,
            isBot: false,
            joinedAt: this.now(),
            leftAt: null,
        };
        list.push(participant);
        this.participants.set(incidentId, list);
        return participant;
    }

    // -- IncidentReader ----------------------------------------------------

    getIncident(id: string): Incident | null {
        return this.incidents.get(id) ?? null;
    }

    listUtterances(incidentId: string, afterSeq?: number): Utterance[] {
        const list = this.utterances.get(incidentId) ?? [];
        return afterSeq === undefined ? [...list] : list.filter((u) => u.seq > afterSeq);
    }

    listParticipants(incidentId: string): Participant[] {
        return [...(this.participants.get(incidentId) ?? [])];
    }

    listTimeline(incidentId: string): TimelineEntry[] {
        return [...(this.timeline.get(incidentId) ?? [])];
    }

    listActions(incidentId: string): ActionItem[] {
        return [...(this.actions.get(incidentId) ?? [])];
    }

    getSituation(incidentId: string): Situation | null {
        return this.situations.get(incidentId) ?? null;
    }

    listChat(incidentId: string): ChatMessage[] {
        return [...(this.chat.get(incidentId) ?? [])];
    }

    getAnalysisStatus(incidentId: string): AnalysisStatus {
        const state = this.analysis.get(incidentId) ?? { cursorSeq: 0, revision: 0, error: null };
        const list = this.utterances.get(incidentId) ?? [];
        return {
            cursorSeq: state.cursorSeq,
            lastSeq: list.length > 0 ? list[list.length - 1].seq : 0,
            revision: state.revision,
            error: state.error,
        };
    }

    getLatestPostmortem(incidentId: string): Postmortem | null {
        const list = this.postmortems.get(incidentId) ?? [];
        return list.length > 0 ? list[list.length - 1] : null;
    }

    recordIdFloor(incidentId: string): { timeline: number; action: number } {
        const max = (ids: string[]) =>
            Math.max(0, ...ids.map((id) => Number.parseInt(id.slice(1), 10) || 0));
        return {
            timeline: max(this.listTimeline(incidentId).map((e) => e.id)),
            action: max(
                [
                    ...this.listActions(incidentId),
                    ...(this.retiredActions.get(incidentId) ?? []),
                ].map((a) => a.id),
            ),
        };
    }

    // -- AnalysisWriter ----------------------------------------------------

    commitAnalysis(incidentId: string, commit: AnalysisCommit): AnalysisStatus {
        upsert(this.timeline, incidentId, commit.timeline);
        upsert(this.actions, incidentId, commit.actions);
        if (commit.situation) {
            this.situations.set(incidentId, commit.situation);
        }
        const state = this.analysis.get(incidentId) ?? { cursorSeq: 0, revision: 0, error: null };
        this.analysis.set(incidentId, {
            cursorSeq: Math.max(state.cursorSeq, commit.cursorSeq),
            revision: state.revision + 1,
            error: null,
        });
        return this.getAnalysisStatus(incidentId);
    }

    replaceAnalysis(
        incidentId: string,
        rebuilt: RebuiltRecord,
        expected: AnalysisHead,
    ): AnalysisStatus | null {
        const status = this.getAnalysisStatus(incidentId);
        if (
            status.lastSeq !== expected.lastSeq ||
            this.listUtterances(incidentId).length !== expected.utteranceCount ||
            status.revision !== expected.revision
        ) {
            return null;
        }
        const now = this.now();
        this.timeline.set(
            incidentId,
            this.listTimeline(incidentId).map((entry) =>
                entry.supersededBy === null
                    ? { ...entry, supersededBy: SUPERSEDED_BY_REBUILD, updatedAt: now }
                    : entry,
            ),
        );
        this.retiredActions.set(incidentId, [
            ...(this.retiredActions.get(incidentId) ?? []),
            ...this.listActions(incidentId),
        ]);
        this.actions.set(incidentId, []);
        if (!rebuilt.situation) this.situations.delete(incidentId);
        const state = this.analysis.get(incidentId) ?? { cursorSeq: 0, revision: 0, error: null };
        this.analysis.set(incidentId, { ...state, cursorSeq: 0 });
        return this.commitAnalysis(incidentId, rebuilt);
    }

    recordAnalysisError(incidentId: string, message: string): AnalysisStatus {
        const state = this.analysis.get(incidentId) ?? { cursorSeq: 0, revision: 0, error: null };
        this.analysis.set(incidentId, { ...state, error: message });
        return this.getAnalysisStatus(incidentId);
    }

    // -- WorkflowWriter ----------------------------------------------------

    updateIncident(id: string, patch: Partial<Omit<Incident, "id">>): Incident {
        const incident = this.incidents.get(id);
        if (!incident) {
            throw new Error(`No incident ${id}`);
        }
        const updated = { ...incident, ...patch };
        this.incidents.set(id, updated);
        return updated;
    }

    addChatMessage(message: Omit<ChatMessage, "id">): ChatMessage {
        const stored = { ...message, id: `C${this.nextChatId++}` };
        const list = this.chat.get(message.incidentId) ?? [];
        list.push(stored);
        this.chat.set(message.incidentId, list);
        return stored;
    }

    updateChatMessage(
        id: string,
        patch: Partial<Pick<ChatMessage, "status" | "error">>,
    ): ChatMessage {
        for (const list of this.chat.values()) {
            const index = list.findIndex((message) => message.id === id);
            if (index >= 0) {
                list[index] = { ...list[index], ...patch };
                return list[index];
            }
        }
        throw new Error(`No chat message ${id}`);
    }

    savePostmortem(postmortem: Omit<Postmortem, "revision">): Postmortem {
        const list = this.postmortems.get(postmortem.incidentId) ?? [];
        const stored: Postmortem = {
            ...postmortem,
            source: postmortem.source ?? "generated",
            basedOnRevision: postmortem.basedOnRevision ?? null,
            editedAt: postmortem.editedAt ?? null,
            revision: list.length + 1,
        };
        list.push(stored);
        this.postmortems.set(postmortem.incidentId, list);
        return stored;
    }

    savePostmortemUnlessEdited(
        postmortem: Omit<Postmortem, "revision">,
        startedFromRevision: number | null,
    ): Postmortem | null {
        const list = this.postmortems.get(postmortem.incidentId) ?? [];
        const editedSince = list.some(
            (p) => p.source === "edited" && p.revision > (startedFromRevision ?? 0),
        );
        return editedSince ? null : this.savePostmortem({ ...postmortem, source: "generated" });
    }

    saveEditedPostmortem(
        incidentId: string,
        markdown: string,
        basedOnRevision: number,
    ): PostmortemEditResult {
        const latest = this.getLatestPostmortem(incidentId);
        if (!latest || latest.revision !== basedOnRevision) return { saved: null, latest };
        return { saved: this.savePostmortem(editedRevision(latest, markdown, this.now())) };
    }

    markPostmortemStale(incidentId: string): Postmortem | null {
        const list = this.postmortems.get(incidentId) ?? [];
        if (list.length === 0) {
            return null;
        }
        list[list.length - 1] = { ...list[list.length - 1], stale: true };
        return list[list.length - 1];
    }

    addActivity(item: Omit<ActivityItem, "id" | "createdAt">): ActivityItem {
        const stored: ActivityItem = { ...item, id: this.nextActivityId++, createdAt: this.now() };
        this.activity.push(stored);
        return stored;
    }
}

function upsert<T extends { id: string }>(
    map: Map<string, T[]>,
    incidentId: string,
    rows: T[],
): void {
    const list = map.get(incidentId) ?? [];
    for (const row of rows) {
        const index = list.findIndex((existing) => existing.id === row.id);
        if (index >= 0) {
            list[index] = row;
        } else {
            list.push(row);
        }
    }
    map.set(incidentId, list);
}
