import type {
    ActionItem,
    ChatMessage,
    Incident,
    Participant,
    Situation,
    TimelineEntry,
} from "../../shared/domain";
import { isoNow, type TimerHandle } from "../lib/clock";
import { LifecycleError } from "./lifecycle";
import type { JoinInfo, WorkflowDeps } from "./ports";

/**
 * Late-joiner catch-up: when someone joins a call that is already under way,
 * post a short briefing in the meeting chat so they can get oriented without
 * interrupting the people working the incident.
 *
 * The message is rendered from the incident record the analyzer already
 * maintains. There is no model call on this path, so a briefing goes out a
 * few seconds after the join instead of waiting on a model.
 *
 * Google Meet bots can only message everyone (a direct message returns
 * cannot_direct_message_non_zoom_participant), so the briefing is public and
 * says so.
 *
 * Someone who was already in the call (the same participant ID coming back,
 * or the same signed-in user's static ID) is not briefed again on rejoin. On
 * Meet a rejoin sometimes keeps the participant ID and sometimes gets a new
 * one; signed-in users also carry a static ID that survives rejoins. Guests
 * have none, so a guest who rejoins with a new ID counts as new, and the
 * cooldown between briefings is what keeps that from turning into repeated
 * messages.
 */

export interface CatchupOptions {
    /** Joins this soon after recording starts are the initial roster, not late joiners. */
    rosterGuardMs: number;
    /** Joins this close together share one message. */
    groupWindowMs: number;
    /** Minimum gap between two automatic briefings in the same meeting. */
    cooldownMs: number;
    /** How long a join waits for enough context before it is dropped. */
    contextWaitMs: number;
    /** How often a waiting join re-checks whether there is enough context yet. */
    contextPollMs: number;
    /** Timeline entries needed before a briefing is useful. */
    minTimelineEntries: number;
}

export const DEFAULT_CATCHUP_OPTIONS: CatchupOptions = {
    rosterGuardMs: 20_000,
    groupWindowMs: 4_000,
    cooldownMs: 45_000,
    contextWaitMs: 60_000,
    contextPollMs: 5_000,
    minTimelineEntries: 2,
};

/** Google Meet's limit is 4,000 characters; stay well under it. */
const MAX_MESSAGE_LENGTH = 3_000;

export type CatchupDecision =
    { action: "brief" } | { action: "wait_for_context" } | { action: "skip"; reason: string };

/**
 * Whether a join deserves a briefing. Pure, so the rules are easy to test and
 * read in one place.
 */
export function decideCatchup(args: {
    incident: Incident;
    participant: Participant;
    nowMs: number;
    hasContext: boolean;
    options: CatchupOptions;
    /** This person (by briefingKey) was already briefed in this call. */
    alreadyBriefed?: boolean;
    /** This person was already in this call earlier (see JoinInfo). */
    rejoined?: boolean;
}): CatchupDecision {
    const { incident, participant, nowMs, hasContext, options } = args;
    if (participant.isBot) return { action: "skip", reason: "the joiner is the bot" };
    if (args.alreadyBriefed) return { action: "skip", reason: "already briefed before rejoining" };
    // Someone who drops and comes back heard the call before; a public
    // briefing would mostly be noise for everyone else.
    if (args.rejoined) return { action: "skip", reason: "rejoined the call" };
    if (!incident.autoCatchup) return { action: "skip", reason: "automatic briefings are off" };
    if (incident.state !== "recording" || !incident.recordingStartedAt) {
        return { action: "skip", reason: "the call is not being recorded" };
    }
    const sinceRecording = nowMs - Date.parse(incident.recordingStartedAt);
    if (sinceRecording < options.rosterGuardMs) {
        return { action: "skip", reason: "joined with the initial roster" };
    }
    return hasContext ? { action: "brief" } : { action: "wait_for_context" };
}

/**
 * Who a briefing was for: the static ID of a signed-in user, which survives a
 * rejoin, or else the participant ID, which may not.
 */
export function briefingKey(participant: Participant): string {
    return participant.stableId ? `stable:${participant.stableId}` : `id:${participant.id}`;
}

/** Enough has been said that a briefing would help: a summary plus a couple of timeline entries. */
export function hasEnoughContext(
    situation: Situation | null,
    timeline: TimelineEntry[],
    minEntries: number,
): boolean {
    const current = timeline.filter((entry) => !entry.supersededBy);
    return Boolean(situation?.briefing) && current.length >= minEntries;
}

/** The chat text. Plain text with newlines: Google Meet does not render formatting. */
export function renderCatchupMessage(args: {
    names: string[];
    situation: Situation | null;
    timeline: TimelineEntry[];
    actions: ActionItem[];
}): string {
    const { names, situation, timeline, actions } = args;
    const who = names.length
        ? `Welcome, ${joinNames(names)}.`
        : "Catch-up for anyone who just joined.";
    const lines = [
        `Incident Scribe catch-up (visible to everyone). ${who}`,
        "This call is transcribed and analyzed by AI. Details below come from what has been said so far.",
        "",
    ];

    // Each field is capped on its own so one long value can never push the
    // root cause or the open actions out of the message.
    if (situation) {
        lines.push(`Situation: ${clip(situation.briefing, 600)}`);
        if (situation.impact) lines.push(`Impact: ${clip(situation.impact, 200)}`);
        if (situation.mitigationStatus) {
            lines.push(`Mitigation: ${clip(situation.mitigationStatus, 200)}`);
        }
        lines.push(`Root cause: ${clip(describeRootCause(situation), 250)}`);
    } else {
        lines.push("Situation: no summary yet.");
    }

    const tried = timeline.filter(
        (entry) => !entry.supersededBy && entry.kind === "mitigation_attempt",
    );
    if (tried.length) {
        lines.push("", "Tried so far:");
        for (const entry of tried.slice(-3)) lines.push(`- ${clip(entry.summary, 200)}`);
    }

    const open = actions.filter((action) => action.status !== "done");
    if (open.length) {
        lines.push("", "Open actions:");
        for (const action of open.slice(0, 5)) {
            lines.push(`- ${clip(action.description, 200)} (${action.owner ?? "unassigned"})`);
        }
    }

    return clip(lines.join("\n"), MAX_MESSAGE_LENGTH);
}

function clip(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function describeRootCause(situation: Situation): string {
    const { status, statement } = situation.rootCause;
    if (status === "confirmed" && statement) return statement;
    if (status === "suspected" && statement) return `not confirmed (suspected: ${statement})`;
    return "unknown";
}

function joinNames(names: string[]): string {
    if (names.length <= 1) return names.join("");
    return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

interface IncidentQueue {
    /** Participants waiting for the next grouped send, keyed by briefingKey. */
    pending: Map<string, { participant: Participant; expiresAtMs: number }>;
    /** briefingKeys of everyone a briefing has gone out to. */
    briefed: Set<string>;
    timer: TimerHandle | null;
    lastSentAtMs: number | null;
}

/**
 * Decides, groups, paces and sends briefings. Register `participantJoined` on
 * the workflow hooks. `sendNow` backs the dashboard's "Send catch-up now".
 */
export class CatchupService {
    private readonly queues = new Map<string, IncidentQueue>();

    constructor(
        private readonly deps: WorkflowDeps,
        private readonly options: CatchupOptions = DEFAULT_CATCHUP_OPTIONS,
    ) {}

    participantJoined(incidentId: string, participant: Participant, join?: JoinInfo): void {
        const { store, runtimes } = this.deps;
        const incident = store.getIncident(incidentId);
        if (!incident) return;
        const scheduler = runtimes.get(incidentId).scheduler;
        const queue = this.queueFor(incidentId);
        const key = briefingKey(participant);
        const decision = decideCatchup({
            incident,
            participant,
            nowMs: scheduler.now(),
            hasContext: this.hasContext(incidentId),
            options: this.options,
            alreadyBriefed: queue.briefed.has(key),
            rejoined: join?.rejoined ?? false,
        });
        if (decision.action === "skip") return;

        // A join that arrives before there is anything to say waits (up to
        // contextWaitMs) instead of being dropped; the flush re-checks it.
        queue.pending.set(key, {
            participant,
            expiresAtMs: scheduler.now() + this.options.contextWaitMs,
        });
        this.scheduleFlush(incidentId, this.options.groupWindowMs);
    }

    /** Manual send from the dashboard: ignores the cooldown and the roster guard. */
    async sendNow(incidentId: string): Promise<ChatMessage> {
        const queue = this.queueFor(incidentId);
        const waiting = [...queue.pending.values()].map((entry) => entry.participant);
        queue.pending.clear();
        const message = await this.send(incidentId, waiting);
        if (!message) throw new LifecycleError("not_found", "Incident not found.");
        return message;
    }

    /** Cancels the pending briefing and forgets an incident that is finished or deleted. */
    dispose(incidentId: string): void {
        const queue = this.queues.get(incidentId);
        if (!queue) return;
        if (queue.timer) this.deps.runtimes.get(incidentId).scheduler.clearTimer(queue.timer);
        this.queues.delete(incidentId);
    }

    private hasContext(incidentId: string): boolean {
        const { store } = this.deps;
        return hasEnoughContext(
            store.getSituation(incidentId),
            store.listTimeline(incidentId),
            this.options.minTimelineEntries,
        );
    }

    private queueFor(incidentId: string): IncidentQueue {
        let queue = this.queues.get(incidentId);
        if (!queue) {
            queue = { pending: new Map(), briefed: new Set(), timer: null, lastSentAtMs: null };
            this.queues.set(incidentId, queue);
        }
        return queue;
    }

    private scheduleFlush(incidentId: string, delayMs: number): void {
        const queue = this.queueFor(incidentId);
        if (queue.timer) return; // a flush is already coming; this join rides along
        const scheduler = this.deps.runtimes.get(incidentId).scheduler;
        queue.timer = scheduler.setTimer(delayMs, async () => {
            queue.timer = null;
            await this.flush(incidentId);
        });
    }

    private async flush(incidentId: string): Promise<void> {
        const { store, runtimes } = this.deps;
        const queue = this.queueFor(incidentId);
        const scheduler = runtimes.get(incidentId).scheduler;
        const now = scheduler.now();
        const incident = store.getIncident(incidentId);

        // Re-check everything right before sending: people leave, recording
        // stops, and the host can switch briefings off while a join waits.
        if (!incident || incident.state !== "recording" || !incident.autoCatchup) {
            queue.pending.clear();
            return;
        }
        const present = new Set(
            store
                .listParticipants(incidentId)
                .filter((p) => !p.leftAt)
                .map((p) => p.id),
        );
        // Someone who has spoken since joining is already part of the
        // conversation. This happens when a join waits for context and the
        // joiner is the one who provides it.
        const utterances = store.listUtterances(incidentId);
        const hasSpokenSince = (participant: Participant) =>
            utterances.some(
                (u) =>
                    u.participantId === participant.id &&
                    Date.parse(u.startedAt) >= Date.parse(participant.joinedAt),
            );
        for (const [key, entry] of queue.pending) {
            if (
                !present.has(entry.participant.id) ||
                entry.expiresAtMs <= now ||
                hasSpokenSince(entry.participant)
            ) {
                queue.pending.delete(key);
            }
        }
        if (queue.pending.size === 0) return;

        if (!this.hasContext(incidentId)) {
            this.scheduleFlush(incidentId, this.options.contextPollMs);
            return;
        }
        if (queue.lastSentAtMs !== null && now - queue.lastSentAtMs < this.options.cooldownMs) {
            this.scheduleFlush(incidentId, queue.lastSentAtMs + this.options.cooldownMs - now);
            return;
        }

        const waiting = [...queue.pending.values()].map((entry) => entry.participant);
        queue.pending.clear();
        await this.send(incidentId, waiting);
    }

    /** Returns null if the incident was deleted while the message was being sent. */
    private async send(
        incidentId: string,
        participants: Participant[],
    ): Promise<ChatMessage | null> {
        const { store, bus, runtimes } = this.deps;
        const runtime = runtimes.get(incidentId);
        const text = renderCatchupMessage({
            names: participants.map((p) => p.name),
            situation: store.getSituation(incidentId),
            timeline: store.listTimeline(incidentId),
            actions: store.listActions(incidentId),
        });
        const createdAt = isoNow(runtime.scheduler);
        this.queueFor(incidentId).lastSentAtMs = runtime.scheduler.now();

        // Record the outcome only after Recall answers. A 200 means Recall
        // accepted the request; Meet gives no delivery receipt, so "accepted"
        // is the strongest status available.
        let status: ChatMessage["status"];
        let failure: string | null = null;
        try {
            status = (await runtime.chat.sendToEveryone(text)).status;
        } catch (error) {
            status = "failed";
            failure = error instanceof Error ? error.message : String(error);
        }
        if (!store.getIncident(incidentId)) return null;
        const message = store.addChatMessage({
            incidentId,
            direction: "outbound",
            kind: "catchup",
            sender: null,
            recipients: "Everyone in the meeting",
            text,
            status,
            error: failure,
            createdAt,
        });
        if (failure) {
            const reason = failure;
            const item = store.addActivity({
                incidentId,
                level: "error",
                source: "chat",
                message: `Catch-up message failed to send: ${reason}`,
            });
            bus.publish(incidentId, { type: "activity", item });
        }
        bus.publish(incidentId, { type: "chat", message });
        // Only a message Recall accepted (or replay simulated) counts as sent.
        if (message.status === "accepted" || message.status === "simulated") {
            const briefed = this.queueFor(incidentId).briefed;
            for (const participant of participants) briefed.add(briefingKey(participant));
            this.deps.hooks?.catchupSent(incidentId, message);
        }
        return message;
    }
}
