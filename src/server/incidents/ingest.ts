import { isoNow } from "../lib/clock";
import type { IncidentBus } from "../lib/bus";
import type { RecallInbound } from "../recall/normalize";
import type { ParticipantInput, SqliteIncidentStore } from "../store/incidentStore";
import type { CaptionService } from "./captions";
import { applyBotStatus, recordActivity } from "./lifecycle";
import type { RuntimeRegistry, WorkflowHooks } from "./ports";
import { recoveredCopyOf } from "./transcriptMatch";

/**
 * Step 2 of the flow: applies one normalized Recall event to an incident.
 *
 * Every write here is idempotent, because the same event can be applied twice
 * (Recall retries, or a restart resumes an event that was half-processed):
 * utterances and inbound chat are unique per source webhook-id, and
 * participant changes only count when they actually change something.
 * Workflow hooks fire only for real changes, so a repeat never triggers a
 * second analysis or catch-up.
 */
export interface IngestDeps {
    store: SqliteIncidentStore;
    bus: IncidentBus;
    hooks: WorkflowHooks;
    runtimes: RuntimeRegistry;
    /** Live captions from partial transcripts. In memory only. */
    captions: Pick<CaptionService, "partial" | "finalized">;
    /** BOT_NAME. Participants with this name are marked as bots. */
    botName: string;
}

export class Ingest {
    constructor(private readonly deps: IngestDeps) {}

    /**
     * @param sourceId the webhook-id (or replay fixture ID) the event came
     *   from; it is the idempotency key for anything this event creates.
     */
    apply(incidentId: string, event: RecallInbound, sourceId: string): void {
        switch (event.kind) {
            case "transcript":
                return this.transcript(incidentId, event, sourceId);
            case "participant":
                return this.participant(incidentId, event);
            case "chat":
                return this.chat(incidentId, event, sourceId);
            case "bot_status":
                applyBotStatus(this.deps, incidentId, event);
                return;
            case "artifact_status":
                return this.artifactStatus(incidentId, event);
            case "ignored":
                recordActivity(this.deps, {
                    incidentId,
                    level: "warn",
                    source: "recall",
                    message: `Ignored a ${event.event} event: ${event.reason}`,
                });
                return;
        }
    }

    private transcript(
        incidentId: string,
        event: Extract<RecallInbound, { kind: "transcript" }>,
        sourceId: string,
    ): void {
        // Partial transcripts are provisional text that a later final event
        // replaces. They are shown as live captions and nothing else: they
        // never become utterances and never reach analysis.
        if (!event.final) {
            this.deps.captions.partial(incidentId, event);
            return;
        }
        if (event.text === "") {
            this.deps.captions.finalized(incidentId, event);
            return;
        }

        const copy = recoveredCopyOf(
            {
                participantId: event.participant.id,
                speaker: event.participant.name,
                text: event.text,
                startOffsetSec: event.startOffsetSec,
                endOffsetSec: event.endOffsetSec,
            },
            this.deps.store.listRecoveredUtterances(incidentId),
        );
        if (copy) {
            this.deps.captions.finalized(incidentId, event);
            recordActivity(this.deps, {
                incidentId,
                level: "info",
                source: "recall",
                message: `A line from ${event.participant.name} arrived live after it had been recovered from Recall's stored transcript (${copy.id}). The recovered line was kept.`,
            });
            return;
        }

        const { value: utterance, changed } = this.deps.store.addUtterance(incidentId, {
            sourceId,
            participantId: event.participant.id,
            speaker: event.participant.name,
            text: event.text,
            startedAt: event.startedAt ?? this.now(incidentId),
            startOffsetSec: event.startOffsetSec,
            endOffsetSec: event.endOffsetSec,
        });
        if (!changed) return;

        this.deps.bus.publish(incidentId, { type: "utterance", utterance });
        // After the utterance, so the dashboard never shows a gap between
        // the caption disappearing and the final line appearing.
        this.deps.captions.finalized(incidentId, event);
        this.deps.bus.publish(incidentId, {
            type: "analysis",
            analysis: this.deps.store.getAnalysisStatus(incidentId),
        });
        this.deps.hooks.utteranceAdded(incidentId, utterance);
    }

    private participant(
        incidentId: string,
        event: Extract<RecallInbound, { kind: "participant" }>,
    ): void {
        const input: ParticipantInput = {
            id: event.participant.id,
            stableId: event.participant.stableId,
            name: event.participant.name,
            isHost: event.participant.isHost,
            // Recall does not send a join event for the bot itself, but another
            // bot with our name (a second incident in the same call) would.
            isBot: event.participant.name === this.deps.botName,
            at: event.at ?? this.now(incidentId),
        };
        const { store, hooks } = this.deps;

        if (event.action === "join") {
            const { value, changed, rejoined } = store.recordJoin(incidentId, input);
            if (!changed) return;
            this.publishParticipants(incidentId);
            if (!value.isBot) hooks.participantJoined(incidentId, value, { rejoined });
        } else if (event.action === "leave") {
            const { value, changed } = store.recordLeave(incidentId, input);
            if (!changed) return;
            this.publishParticipants(incidentId);
            hooks.participantLeft(incidentId, value);
        } else {
            const { changed } = store.recordUpdate(incidentId, input);
            if (changed) this.publishParticipants(incidentId);
        }
    }

    private chat(
        incidentId: string,
        event: Extract<RecallInbound, { kind: "chat" }>,
        sourceId: string,
    ): void {
        const { value: message, changed } = this.deps.store.addInboundChat(sourceId, {
            incidentId,
            direction: "inbound",
            kind: "participant",
            sender: event.participant.name,
            recipients: event.to ?? "everyone",
            text: event.text,
            status: "received",
            error: null,
            createdAt: event.at ?? this.now(incidentId),
        });
        if (!changed) return;

        this.deps.bus.publish(incidentId, { type: "chat", message });
        // Recall does not echo the bot's own messages back, but if a message
        // ever arrives under the bot's name, answering it could start a loop.
        if (message.sender !== this.deps.botName) {
            this.deps.hooks.chatReceived(incidentId, message);
        }
    }

    private artifactStatus(
        incidentId: string,
        event: Extract<RecallInbound, { kind: "artifact_status" }>,
    ): void {
        const failed = event.code === "failed";
        const sub = event.subCode ? ` (${event.subCode})` : "";
        recordActivity(this.deps, {
            incidentId,
            level: failed ? "error" : "info",
            source: "recall",
            message: failed
                ? `Recall reported the ${event.artifact} failed${sub}. The live transcript already stored here is unaffected.`
                : `Recall ${event.artifact} status: ${event.code}${sub}`,
        });
        // Recall's stored transcript is final: compare it with what arrived
        // live (incidents/reconcile.ts). Processed once per webhook-id, like
        // every event; a repeated transcript.done is harmless downstream.
        if (event.artifact === "transcript" && event.code === "done") {
            this.deps.hooks.transcriptDone(incidentId, {
                botId: event.botId,
                transcriptId: event.transcriptId,
                recordingId: event.recordingId,
            });
        }
    }

    private publishParticipants(incidentId: string): void {
        this.deps.bus.publish(incidentId, {
            type: "participants",
            participants: this.deps.store.listParticipants(incidentId),
        });
    }

    private now(incidentId: string): string {
        return isoNow(this.deps.runtimes.get(incidentId).scheduler);
    }
}
