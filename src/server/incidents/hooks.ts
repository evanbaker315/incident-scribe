import type { ReconciliationSummary } from "../../shared/api";
import type {
    ChatMessage,
    Incident,
    Participant,
    Postmortem,
    Utterance,
} from "../../shared/domain";
import type { JoinInfo, RecordUpdate, TranscriptRef, WorkflowHooks } from "./ports";

/**
 * Fans workflow notifications out to every module that cares (analyzer,
 * catch-up, finalizer...). Ingest only knows about this one object.
 *
 * Listeners implement any subset of WorkflowHooks. A listener that throws is
 * logged and skipped: one broken feature must not stop transcript ingestion
 * or the other listeners.
 */
export type HookListener = Partial<WorkflowHooks>;

export class HookHub implements WorkflowHooks {
    private readonly listeners = new Set<HookListener>();

    /** Registers a listener. Returns a function that removes it again. */
    add(listener: HookListener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    utteranceAdded(incidentId: string, utterance: Utterance): void {
        this.emit("utteranceAdded", (l) => l.utteranceAdded?.(incidentId, utterance));
    }

    participantJoined(incidentId: string, participant: Participant, join?: JoinInfo): void {
        this.emit("participantJoined", (l) => l.participantJoined?.(incidentId, participant, join));
    }

    participantLeft(incidentId: string, participant: Participant): void {
        this.emit("participantLeft", (l) => l.participantLeft?.(incidentId, participant));
    }

    chatReceived(incidentId: string, message: ChatMessage): void {
        this.emit("chatReceived", (l) => l.chatReceived?.(incidentId, message));
    }

    stateChanged(incidentId: string, incident: Incident): void {
        this.emit("stateChanged", (l) => l.stateChanged?.(incidentId, incident));
    }

    catchupSent(incidentId: string, message: ChatMessage): void {
        this.emit("catchupSent", (l) => l.catchupSent?.(incidentId, message));
    }

    postmortemSaved(incidentId: string, postmortem: Postmortem): void {
        this.emit("postmortemSaved", (l) => l.postmortemSaved?.(incidentId, postmortem));
    }

    reconciliationFinished(incidentId: string, summary: ReconciliationSummary): void {
        this.emit("reconciliationFinished", (l) => l.reconciliationFinished?.(incidentId, summary));
    }

    transcriptDone(incidentId: string, ref: TranscriptRef): void {
        this.emit("transcriptDone", (l) => l.transcriptDone?.(incidentId, ref));
    }

    recordUpdated(incidentId: string, update: RecordUpdate): void {
        this.emit("recordUpdated", (l) => l.recordUpdated?.(incidentId, update));
    }

    private emit(name: keyof WorkflowHooks, call: (listener: HookListener) => void): void {
        for (const listener of this.listeners) {
            try {
                call(listener);
            } catch (error) {
                console.error(`[hooks] ${name} listener failed`, error);
            }
        }
    }
}
