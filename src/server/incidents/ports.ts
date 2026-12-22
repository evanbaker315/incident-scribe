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
} from "../../shared/domain";
import type { ReconciliationSummary } from "../../shared/api";
import type { IncidentBus } from "../lib/bus";
import type { Scheduler } from "../lib/clock";
import type { LlmProvider } from "../llm/provider";

/**
 * Internal contracts between the parts of the incident workflow.
 *
 * The flow, in the order a developer should read it:
 *
 *   1. recall/webhooks.ts   verify, store the raw event as pending, return 200
 *   2. incidents/ingest.ts  normalize it and write utterances, participants, chat, status
 *   3. incidents/analyzer.ts   turn new utterances into timeline, actions and situation
 *   4. http/sse.ts          push every change to the dashboard
 *   5. incidents/catchup.ts brief people who join late, in meeting chat
 *   6. incidents/finalize.ts   when the call ends, write the postmortem
 *   7. incidents/reconcile.ts  after transcript.done, fill in lines lost live
 *   8. plugins/host.ts      run plugins: @scribe commands and reactions to the call
 *
 * Each module depends on these interfaces, not on each other, so each can be
 * tested on its own with an in-memory store and a VirtualScheduler.
 */

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

export interface IncidentReader {
    getIncident(id: string): Incident | null;
    listUtterances(incidentId: string, afterSeq?: number): Utterance[];
    listParticipants(incidentId: string): Participant[];
    /** All entries including superseded ones, oldest first. */
    listTimeline(incidentId: string): TimelineEntry[];
    listActions(incidentId: string): ActionItem[];
    getSituation(incidentId: string): Situation | null;
    listChat(incidentId: string): ChatMessage[];
    getAnalysisStatus(incidentId: string): AnalysisStatus;
    getLatestPostmortem(incidentId: string): Postmortem | null;
    /**
     * The highest timeline ("T") and action ("A") numbers ever assigned,
     * including rows retired by a rebuild, so a new ID never reuses one.
     * Optional: without it, IDs continue from the rows listed.
     */
    recordIdFloor?(incidentId: string): { timeline: number; action: number };
}

/** One analysis batch, applied atomically. */
export interface AnalysisCommit {
    /** The seq of the last utterance this batch covered. */
    cursorSeq: number;
    /** New or changed timeline entries (full rows). */
    timeline: TimelineEntry[];
    /** New or changed action items (full rows). */
    actions: ActionItem[];
    /** The new situation, or null to leave it unchanged. */
    situation: Situation | null;
    /**
     * For diagnostics: which utterances this batch analyzed and which model
     * call produced it. Stored with the revision the commit creates, so the
     * event trace can tell live analysis from a post-call rebuild.
     */
    batch?: {
        kind: "live" | "rebuild";
        utteranceIds: string[];
        modelCallId: number | null;
    };
}

export interface AnalysisWriter {
    /**
     * Upserts the rows, replaces the situation, moves the cursor to
     * `cursorSeq`, increments the analysis revision and clears the error,
     * all in one transaction. Returns the new status.
     */
    commitAnalysis(incidentId: string, commit: AnalysisCommit): AnalysisStatus;
    /** Records an analysis failure without moving the cursor. */
    recordAnalysisError(incidentId: string, message: string): AnalysisStatus;
    /**
     * Swaps in a record rebuilt from the whole transcript (after transcript
     * recovery), in one transaction, only if the transcript head and the
     * analysis revision still equal `expected`. Current timeline entries and
     * actions are kept as history, superseded by the rebuild; the new rows
     * replace them. Returns null, changing nothing, if anything moved.
     * Optional: stores without it cannot rebuild.
     */
    replaceAnalysis?(
        incidentId: string,
        rebuilt: RebuiltRecord,
        expected: AnalysisHead,
    ): AnalysisStatus | null;
}

/** A complete analysis result, produced by a chronological rebuild. */
export interface RebuiltRecord {
    cursorSeq: number;
    /**
     * Each rebuild batch's utterance IDs and model call, in order. The store
     * records them as analysis batches of kind "rebuild" in the same
     * transaction as the swap, for the diagnostics trace.
     */
    batches?: { utteranceIds: string[]; modelCallId: number | null }[];
    timeline: TimelineEntry[];
    actions: ActionItem[];
    situation: Situation | null;
}

/** What a rebuild started from; the swap only happens if it is unchanged. */
export interface AnalysisHead {
    lastSeq: number;
    utteranceCount: number;
    revision: number;
}

export interface WorkflowWriter {
    updateIncident(id: string, patch: Partial<Omit<Incident, "id">>): Incident;
    addChatMessage(message: Omit<ChatMessage, "id">): ChatMessage;
    updateChatMessage(
        id: string,
        patch: Partial<Pick<ChatMessage, "status" | "error">>,
    ): ChatMessage;
    /** Saves a new postmortem revision (revision number assigned by the store). */
    savePostmortem(postmortem: Omit<Postmortem, "revision">): Postmortem;
    /**
     * Saves a *generated* revision only if no person has edited the
     * postmortem since `startedFromRevision`, checked inside the same
     * transaction as the insert. Returns null when the save was refused.
     */
    savePostmortemUnlessEdited(
        postmortem: Omit<Postmortem, "revision">,
        startedFromRevision: number | null,
    ): Postmortem | null;
    /**
     * Saves a person's edit as a new revision, only if `basedOnRevision` is
     * still the latest (checked in the same transaction as the insert).
     */
    saveEditedPostmortem(
        incidentId: string,
        markdown: string,
        basedOnRevision: number,
    ): PostmortemEditResult;
    /** Flags the latest revision stale. Returns it, or null if there is none. */
    markPostmortemStale(incidentId: string): Postmortem | null;
    addActivity(item: Omit<ActivityItem, "id" | "createdAt">): ActivityItem;
}

/** The saved edit, or null with the revision that is now latest (a stale base). */
export type PostmortemEditResult =
    { saved: Postmortem } | { saved: null; latest: Postmortem | null };

export type IncidentStore = IncidentReader & AnalysisWriter & WorkflowWriter;

// ---------------------------------------------------------------------------
// Outbound chat
// ---------------------------------------------------------------------------

export interface ChatSendResult {
    /** "accepted": Recall took the request. "simulated": replay, nothing was sent. */
    status: "accepted" | "simulated";
}

/**
 * Sends a message to everyone in the meeting.
 *
 * Google Meet only supports "everyone": a direct message to one participant
 * returns HTTP 400 cannot_direct_message_non_zoom_participant (verified on a
 * live call). Rejects on failure.
 */
export interface ChatSender {
    sendToEveryone(text: string): Promise<ChatSendResult>;
}

// ---------------------------------------------------------------------------
// Per-incident runtime
// ---------------------------------------------------------------------------

/**
 * What differs between a live incident and a simulated one. Live incidents get
 * a RealScheduler, the configured model (or none) and a sender that calls
 * Recall. Replay gets a VirtualScheduler, the mock model and a sender that
 * only records.
 */
export interface IncidentRuntime {
    scheduler: Scheduler;
    /** null in transcript-only mode, when no working model key is configured. */
    llm: LlmProvider | null;
    /** Model used for the postmortem narrative; defaults to `llm`. */
    postmortemLlm: LlmProvider | null;
    chat: ChatSender;
}

export interface RuntimeRegistry {
    get(incidentId: string): IncidentRuntime;
}

// ---------------------------------------------------------------------------
// Workflow notifications
// ---------------------------------------------------------------------------

/**
 * What ingest tells the rest of the workflow after it has stored something.
 * Implementations must return quickly and do their work asynchronously: ingest
 * runs right after a webhook is acknowledged and must not be held up by a
 * model call or a chat send.
 */
export interface WorkflowHooks {
    /** A finalized utterance was stored. Partial transcripts never reach this. */
    utteranceAdded(incidentId: string, utterance: Utterance): void;
    /** A human participant joined (never called for this app's own bot). */
    participantJoined(incidentId: string, participant: Participant, join?: JoinInfo): void;
    /** A participant left. */
    participantLeft(incidentId: string, participant: Participant): void;
    /** Someone typed in the meeting chat. */
    chatReceived(incidentId: string, message: ChatMessage): void;
    /** The incident moved to a new capture state. */
    stateChanged(incidentId: string, incident: Incident): void;
    /** A catch-up was sent to meeting chat and Recall accepted it (or replay simulated it). */
    catchupSent(incidentId: string, message: ChatMessage): void;
    /** A postmortem revision was saved, generated or edited. */
    postmortemSaved(incidentId: string, postmortem: Postmortem): void;
    /** Post-call transcript reconciliation finished (whether or not anything was recovered). */
    reconciliationFinished(incidentId: string, summary: ReconciliationSummary): void;
    /** Recall finished its stored transcript of the call (transcript.done). */
    transcriptDone(incidentId: string, ref: TranscriptRef): void;
    /**
     * The analyzer stored new or changed timeline entries, actions or
     * situation. Plugins turn this into actionChanged, timelineEntryAdded and
     * rootCauseChanged (plugins/host.ts).
     */
    recordUpdated(incidentId: string, update: RecordUpdate): void;
}

/** The incident record as it was before an analysis update. */
export interface RecordSnapshot {
    timeline: TimelineEntry[];
    actions: ActionItem[];
    situation: Situation | null;
}

/**
 * One analysis update. A live batch carries only the rows it wrote. A rebuild
 * (after transcript recovery) carries the whole new record with new IDs, so a
 * listener has to match rebuilt rows to `before` by content, not by ID.
 */
export interface RecordUpdate {
    rebuilt: boolean;
    before: RecordSnapshot;
    timeline: TimelineEntry[];
    actions: ActionItem[];
    /** The new situation, or null when this update left it unchanged. */
    situation: Situation | null;
}

/** What ingest knows about a join beyond the participant itself. */
export interface JoinInfo {
    /**
     * The person was already in this call earlier: the same participant ID
     * came back, or the same signed-in user (stable ID) joined with a new one.
     */
    rejoined: boolean;
}

/** The Recall IDs carried by transcript.done. */
export interface TranscriptRef {
    botId: string | null;
    transcriptId: string | null;
    recordingId: string | null;
}

/** Shared dependencies handed to each workflow module. */
export interface WorkflowDeps {
    store: IncidentStore;
    bus: IncidentBus;
    runtimes: RuntimeRegistry;
    /**
     * Lets a workflow module announce its own results (catch-up sent,
     * postmortem saved, reconciliation finished, record updated) to other
     * modules, such as external outputs and plugins.
     */
    hooks?: Pick<
        WorkflowHooks,
        "catchupSent" | "postmortemSaved" | "reconciliationFinished" | "recordUpdated"
    >;
}
