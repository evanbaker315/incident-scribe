import type { Caption } from "../../shared/api";
import type { Incident, IncidentState } from "../../shared/domain";
import type { IncidentBus } from "../lib/bus";
import { isoNow, type TimerHandle } from "../lib/clock";
import type { IncidentReader, RuntimeRegistry } from "./ports";

/**
 * Live captions: the text someone is saying right now, before Recall
 * finalizes it.
 *
 * Recall sends `transcript.partial_data` several times a second while a
 * person speaks, each one the provider's latest guess at the whole utterance
 * so far ("the data" -> "the database" -> "the database pool is"). Then one
 * `transcript.data` arrives with the final text, which becomes a stored
 * utterance. Partials are provisional by design, so this module keeps them in
 * memory only: they are published to the dashboard as `caption` events and
 * never stored, analyzed or shown in a snapshot.
 *
 * A caption's key is the participant plus the start offset of its first
 * word, so the dashboard can tell one utterance from the next. Webhooks can
 * arrive late or out of order, so the timing rules are:
 *
 *   - A partial that starts before the participant's last final ended is
 *     obsolete (a late partial for text that is already final) and ignored.
 *     One that starts exactly at that end is the next utterance and is kept.
 *   - A final clears only captions that started before it ended, so a late
 *     final for an earlier utterance never clears a newer caption.
 *   - Each person has at most one caption, the utterance they are speaking
 *     now. A newer utterance replaces an older one; a late partial for an
 *     older utterance never replaces a newer one.
 *   - A caption with no update for 8 seconds is cleared, through the
 *     incident's Scheduler so replay stays deterministic.
 *   - All captions are cleared when capture ends.
 *
 * When Recall leaves out word offsets, the same rules fall back to arrival
 * order: the key uses the arrival time of the first partial, and a final
 * clears every caption that arrived before it.
 */

/** What captions need from a transcript event, final or partial. */
export interface CaptionInput {
    participant: { id: string; name: string };
    text: string;
    startOffsetSec: number | null;
    endOffsetSec: number | null;
}

export interface CaptionOptions {
    /** How long a caption stays up without an update. */
    ttlMs: number;
}

export const DEFAULT_CAPTION_OPTIONS: CaptionOptions = { ttlMs: 8_000 };

export interface CaptionDeps {
    store: Pick<IncidentReader, "getIncident">;
    bus: IncidentBus;
    runtimes: RuntimeRegistry;
}

/** States in which the call is over and nobody is speaking any more. */
const CAPTURE_OVER: readonly IncidentState[] = ["ending", "finalizing", "completed", "failed"];

interface LiveCaption {
    caption: Caption;
    /** Scheduler time the first partial for this key arrived; the fallback ordering. */
    firstArrivalMs: number;
    expiry: TimerHandle;
}

interface IncidentCaptions {
    /** The live caption per participant ID. */
    live: Map<string, LiveCaption>;
    /** End offset of the latest final per participant ID. */
    lastFinalEndSec: Map<string, number>;
}

export class CaptionService {
    private readonly incidents = new Map<string, IncidentCaptions>();

    constructor(
        private readonly deps: CaptionDeps,
        private readonly options: CaptionOptions = DEFAULT_CAPTION_OPTIONS,
    ) {}

    /** A partial transcript arrived: show it, unless it is obsolete. */
    partial(incidentId: string, input: CaptionInput): void {
        const incident = this.deps.store.getIncident(incidentId);
        if (!incident || CAPTURE_OVER.includes(incident.state) || input.text === "") return;

        const state = this.stateFor(incidentId);
        const participantId = input.participant.id;
        const start = input.startOffsetSec;
        const lastFinalEnd = state.lastFinalEndSec.get(participantId);
        if (start !== null && lastFinalEnd !== undefined && start < lastFinalEnd) return;

        const current = state.live.get(participantId);
        const currentStart = current?.caption.startOffsetSec ?? null;
        if (start !== null && currentStart !== null && start < currentStart) return;

        const scheduler = this.deps.runtimes.get(incidentId).scheduler;
        const now = scheduler.now();
        let key: string;
        if (start !== null) {
            key = `${participantId}@${start}`;
        } else if (current && currentStart === null) {
            key = current.caption.key; // no offsets: keep extending the caption on screen
        } else {
            key = `${participantId}@arrival:${now}`;
        }

        if (current && current.caption.key !== key) this.remove(incidentId, participantId);
        const kept = current?.caption.key === key ? current : undefined;
        if (kept) scheduler.clearTimer(kept.expiry);

        const caption: Caption = {
            key,
            participantId,
            speaker: input.participant.name,
            text: input.text,
            startOffsetSec: start,
            at: isoNow(scheduler),
        };
        state.live.set(participantId, {
            caption,
            firstArrivalMs: kept?.firstArrivalMs ?? now,
            expiry: scheduler.setTimer(this.options.ttlMs, () => {
                if (state.live.get(participantId)?.caption.key === key) {
                    this.remove(incidentId, participantId);
                }
            }),
        });
        this.deps.bus.publish(incidentId, { type: "caption", caption });
    }

    /** A final transcript arrived (and is now a stored utterance): clear what it replaces. */
    finalized(incidentId: string, input: CaptionInput): void {
        const state = this.stateFor(incidentId);
        const participantId = input.participant.id;
        const end = input.endOffsetSec;
        if (end !== null) {
            const previous = state.lastFinalEndSec.get(participantId) ?? end;
            state.lastFinalEndSec.set(participantId, Math.max(end, previous));
        }

        const current = state.live.get(participantId);
        if (!current) return;
        const start = current.caption.startOffsetSec;
        const replacedByThisFinal =
            end !== null && start !== null
                ? start < end
                : current.firstArrivalMs <= this.deps.runtimes.get(incidentId).scheduler.now();
        if (replacedByThisFinal) this.remove(incidentId, participantId);
    }

    /** Workflow hook: nobody is speaking once the call has ended. */
    stateChanged(incidentId: string, incident: Incident): void {
        if (CAPTURE_OVER.includes(incident.state)) this.dispose(incidentId);
    }

    /** Clears every caption for the incident and forgets it. */
    dispose(incidentId: string): void {
        const state = this.incidents.get(incidentId);
        if (!state) return;
        for (const participantId of [...state.live.keys()]) this.remove(incidentId, participantId);
        this.incidents.delete(incidentId);
    }

    private remove(incidentId: string, participantId: string): void {
        const state = this.incidents.get(incidentId);
        const live = state?.live.get(participantId);
        if (!state || !live) return;
        this.deps.runtimes.get(incidentId).scheduler.clearTimer(live.expiry);
        state.live.delete(participantId);
        this.deps.bus.publish(incidentId, { type: "caption_clear", key: live.caption.key });
    }

    private stateFor(incidentId: string): IncidentCaptions {
        let state = this.incidents.get(incidentId);
        if (!state) {
            state = { live: new Map(), lastFinalEndSec: new Map() };
            this.incidents.set(incidentId, state);
        }
        return state;
    }
}
