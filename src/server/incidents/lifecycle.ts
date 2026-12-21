import type { CreateIncidentRequest } from "../../shared/api";
import {
    TERMINAL_STATES,
    type ActivityItem,
    type AnalysisMode,
    type Incident,
    type IncidentState,
} from "../../shared/domain";
import type { IncidentBus } from "../lib/bus";
import { RecallApiError, type RecallClient, type RetryNotice } from "../recall/client";
import type { SqliteIncidentStore } from "../store/incidentStore";
import type { RuntimeRegistry, WorkflowHooks } from "./ports";

/**
 * The capture lifecycle of a live incident:
 *
 *   created -> requesting -> joining -> waiting_room -> in_call -> recording -> ending
 *
 * `requesting` is owned by this app (Create Bot is in flight). Everything
 * after it follows Recall's bot status webhooks (applyBotStatus below). The
 * finalizer, not this file, moves `ending` on to `finalizing` and `completed`.
 *
 * Bot statuses: https://docs.recall.ai/docs/bot-status-change-events
 * Sub codes:    https://docs.recall.ai/docs/sub-codes
 */

/** Something the caller asked for that the incident's current state does not allow. */
export class LifecycleError extends Error {
    constructor(
        readonly code: "not_found" | "conflict" | "live_disabled",
        message: string,
    ) {
        super(message);
        this.name = "LifecycleError";
    }
}

interface NotifyDeps {
    store: SqliteIncidentStore;
    bus: IncidentBus;
}

/** Stores an activity item and pushes it to the incident's dashboards. */
export function recordActivity(
    deps: NotifyDeps,
    item: Omit<ActivityItem, "id" | "createdAt">,
): ActivityItem {
    const stored = deps.store.addActivity(item);
    if (stored.incidentId) deps.bus.publish(stored.incidentId, { type: "activity", item: stored });
    return stored;
}

/** Writes an incident change, publishes it, and tells the workflow if the state moved. */
function saveIncident(
    deps: NotifyDeps & { hooks: WorkflowHooks },
    before: Incident,
    patch: Partial<Omit<Incident, "id">>,
): Incident {
    const after = deps.store.updateIncident(before.id, patch);
    deps.bus.publish(after.id, { type: "incident", incident: after });
    if (after.state !== before.state) deps.hooks.stateChanged(after.id, after);
    return after;
}

// ---------------------------------------------------------------------------
// Bot status webhooks -> incident state
// ---------------------------------------------------------------------------

export interface BotStatus {
    /** Open set: Recall may add codes without notice. */
    code: string;
    subCode: string | null;
    /** Recall's timestamp for the status change. Used for ordering. */
    updatedAt: string;
}

export interface StatusDeps extends NotifyDeps {
    hooks: WorkflowHooks;
    botName: string;
}

const STATE_ORDER: Record<IncidentState, number> = {
    created: 0,
    requesting: 1,
    joining: 2,
    waiting_room: 3,
    in_call: 4,
    recording: 5,
    ending: 6,
    finalizing: 7,
    completed: 8,
    failed: 8,
};

/**
 * Applies one bot status webhook to the incident.
 *
 * Three rules keep out-of-order and repeated webhooks harmless:
 *   1. completed and failed are final.
 *   2. A status older (by Recall's updated_at) than the last one applied is ignored.
 *   3. Once the call has ended, no status moves the incident back into the call.
 */
export function applyBotStatus(deps: StatusDeps, incidentId: string, status: BotStatus): Incident {
    const incident = deps.store.getIncident(incidentId);
    if (!incident) throw new Error(`Incident ${incidentId} not found`);
    if (TERMINAL_STATES.includes(incident.state)) return incident;

    const lastAppliedAt = deps.store.getRecallStatusAt(incidentId);
    // Strictly older only: Date.parse drops Recall's microseconds, so two
    // distinct statuses can tie at millisecond precision.
    if (lastAppliedAt && Date.parse(status.updatedAt) < Date.parse(lastAppliedAt)) {
        return incident;
    }

    const hasCapture =
        incident.recordingStartedAt !== null ||
        deps.store.getAnalysisStatus(incidentId).lastSeq > 0;
    const transition = mapBotStatus(status, incident, hasCapture, deps.botName);
    if (!transition) {
        recordActivity(deps, {
            incidentId,
            level: "info",
            source: "recall",
            message: `Recall reported bot status "${status.code}"${status.subCode ? ` (${status.subCode})` : ""}. This app does not act on it.`,
        });
        return incident;
    }

    deps.store.setRecallStatusAt(incidentId, status.updatedAt);

    if (STATE_ORDER[incident.state] >= STATE_ORDER.ending) return incident;

    const unchanged =
        transition.state === incident.state &&
        transition.detail === incident.stateDetail &&
        Object.keys(transition.patch).length === 0;
    if (unchanged) return incident;

    const updated = saveIncident(deps, incident, {
        state: transition.state,
        stateDetail: transition.detail,
        ...transition.patch,
    });
    recordActivity(deps, {
        incidentId,
        level: transition.level,
        source: "recall",
        message: transition.message,
    });
    return updated;
}

interface Transition {
    state: IncidentState;
    detail: string | null;
    patch: Partial<Pick<Incident, "recordingStartedAt" | "endedAt">>;
    level: ActivityItem["level"];
    message: string;
}

function mapBotStatus(
    status: BotStatus,
    incident: Incident,
    hasCapture: boolean,
    botName: string,
): Transition | null {
    const at = status.updatedAt;
    const endedAt = incident.endedAt ? {} : { endedAt: at };
    const sub = status.subCode;

    switch (status.code) {
        case "joining_call":
            return info("joining", "The bot is joining the call", "Bot is joining the call");
        case "in_waiting_room": {
            const detail = `Waiting for a host to admit '${botName}' in Google Meet`;
            return info("waiting_room", detail, detail);
        }
        case "in_call_not_recording":
            return info("in_call", "In the call, not recording yet", "Bot is in the call");
        case "recording_permission_allowed":
            return info("in_call", "Recording permission granted", "Recording permission granted");
        case "recording_permission_denied":
            return {
                state: "in_call",
                detail: `The bot is in the call but was denied permission to record${sub ? ` (${sub})` : ""}`,
                patch: {},
                level: "warn",
                message: `Recording permission denied${sub ? ` (${sub})` : ""}`,
            };
        case "in_call_recording":
            return {
                state: "recording",
                detail: null,
                patch: incident.recordingStartedAt ? {} : { recordingStartedAt: at },
                level: "info",
                message: "Bot is recording; transcript is flowing",
            };
        case "call_ended":
        case "done": {
            // bot.done usually follows call_ended, which already set the
            // reason; on its own it only says the bot is gone.
            const reason =
                status.code === "call_ended" ? callEndedReason(sub) : "The bot has left the call.";
            // A bot that left before capturing anything (never admitted, kicked
            // from the waiting room) is a failed capture, not an incident to finalize.
            if (!hasCapture) {
                return {
                    state: "failed",
                    detail: `Nothing was captured. ${reason}`,
                    patch: endedAt,
                    level: "error",
                    message: `Bot left without capturing anything: ${reason}`,
                };
            }
            return {
                state: "ending",
                detail: reason,
                patch: endedAt,
                level: "info",
                message: `Call ended for the bot: ${reason}`,
            };
        }
        case "fatal": {
            const hint = fatalHint(sub);
            return {
                state: hasCapture ? "ending" : "failed",
                detail: hint,
                patch: endedAt,
                level: "error",
                message: `Bot failed: ${hint}`,
            };
        }
        default:
            return null;
    }

    function info(state: IncidentState, detail: string, message: string): Transition {
        return { state, detail, patch: {}, level: "info", message };
    }
}

/** Plain-language reason for bot.call_ended. The raw sub_code is kept for developers. */
function callEndedReason(subCode: string | null): string {
    const reasons: Record<string, string> = {
        bot_received_leave_call: "Capture was stopped from the dashboard.",
        call_ended_by_host: "The host ended the call.",
        call_ended_by_platform_idle: "Google Meet ended the call because it was idle.",
        timeout_exceeded_waiting_room:
            "Nobody admitted the bot from the waiting room within 10 minutes.",
        timeout_exceeded_noone_joined: "Nobody joined the call.",
        timeout_exceeded_everyone_left: "Everyone else left the call.",
        timeout_exceeded_silence_detected: "The bot left because only bots seemed to remain.",
        timeout_exceeded_only_bots_detected_using_participant_names:
            "The bot left because only bots seemed to remain.",
        timeout_exceeded_only_bots_detected_using_participant_events:
            "The bot left because only bots seemed to remain.",
        bot_kicked_from_call: "The bot was removed from the call.",
        bot_kicked_from_waiting_room: "The bot was removed from the waiting room.",
        meeting_not_started: "The meeting had not started.",
    };
    if (!subCode) return "The call ended.";
    return `${reasons[subCode] ?? "The call ended."} (call_ended: ${subCode})`;
}

/** What to tell the user when a bot fails, keyed by Recall's fatal sub_code. */
function fatalHint(subCode: string | null): string {
    const hints: Record<string, string> = {
        meeting_link_invalid:
            "The meeting does not exist or the link is invalid. Check the Google Meet URL.",
        meeting_link_expired: "The meeting link has expired.",
        meeting_ended: "The meeting has already ended.",
        meeting_not_started: "The meeting has not started yet. Start it, then try again.",
        meeting_full: "The meeting is full.",
        meeting_locked: "The meeting is locked.",
        failed_to_launch_in_time:
            "Recall could not launch the bot in time. Start a new incident to try again.",
        bot_errored: "The bot ran into an unexpected error.",
        google_meet_knocking_disabled:
            "The meeting's settings do not let guests ask to join. Allow knocking in Google Meet.",
        google_meet_organisation_restricted:
            "The meeting only admits members of the host's organization. Allow external guests.",
        google_meet_bot_blocked: "Google Meet did not allow the bot to join.",
        google_meet_meeting_room_not_ready: "The Google Meet room was not ready.",
        google_meet_internal_error: "Google Meet had an internal error.",
    };
    if (!subCode) return "The bot stopped with an error.";
    return `${hints[subCode] ?? "The bot stopped with an error."} (fatal: ${subCode})`;
}

// ---------------------------------------------------------------------------
// Starting and stopping the bot
// ---------------------------------------------------------------------------

/** Lets lifecycle trigger reprocessing without depending on the webhook module. */
export interface UnmatchedEvents {
    /** Re-run stored events for a bot that had no incident when they arrived. */
    reprocessUnmatched(botId: string): Promise<void>;
}

export interface LifecycleDeps extends StatusDeps {
    runtimes: RuntimeRegistry;
    /** null when live mode is not configured. */
    client: RecallClient | null;
    /** PUBLIC_URL without a trailing slash; null when not configured. */
    publicUrl: string | null;
    /** Why live mode is unavailable, e.g. "Missing RECALL_API_KEY in .env". */
    liveDisabledReason: string | null;
    /** Analysis mode recorded on new live incidents. */
    analysisMode: AnalysisMode;
    unmatched: UnmatchedEvents;
    /**
     * Which external outputs are configured. An opt-in for one that is not is
     * stored as off, so the incident never claims to post somewhere it cannot.
     */
    outputsConfigured?: { slack: boolean; discord: boolean };
}

/** Incident states during which a bot may be in the meeting. */
export const ACTIVE_CAPTURE_STATES: readonly IncidentState[] = [
    "requesting",
    "joining",
    "waiting_room",
    "in_call",
    "recording",
];

export class BotLifecycle {
    /** Background work (Create Bot, leave_call), tracked so tests and shutdown can wait for it. */
    private readonly background = new Set<Promise<void>>();

    constructor(private readonly deps: LifecycleDeps) {}

    /** Creates a live incident and sends a bot. Returns at once with state `requesting`. */
    createLiveIncident(request: CreateIncidentRequest): Incident {
        this.requireLive();
        const incident = this.deps.store.createIncident({
            title: request.title,
            service: request.service ?? null,
            severity: request.severity ?? null,
            meetingUrl: request.meetingUrl,
            mode: "live",
            autoCatchup: request.autoCatchup ?? true,
            analysisMode: this.deps.analysisMode,
            outputs: {
                slack: (request.postToSlack ?? false) && !!this.deps.outputsConfigured?.slack,
                discord: (request.postToDiscord ?? false) && !!this.deps.outputsConfigured?.discord,
            },
            retention: request.zeroDataRetention ? "none" : "timed_24h",
        });
        return this.start(incident.id);
    }

    /**
     * Sends the bot for an existing incident. Only one start is allowed per
     * incident: a second call while the request is pending, or once a bot
     * exists, is rejected instead of creating a second bot.
     */
    start(incidentId: string): Incident {
        const { client, publicUrl } = this.requireLive();
        const before = this.requireIncident(incidentId);

        const incident = this.deps.store.beginBotRequest(incidentId);
        if (!incident) {
            throw new LifecycleError(
                "conflict",
                before.botId
                    ? "A bot has already been created for this incident."
                    : `A bot cannot be requested while the incident is ${before.state}.`,
            );
        }
        this.deps.bus.publish(incident.id, { type: "incident", incident });
        this.deps.hooks.stateChanged(incident.id, incident);

        this.runInBackground(this.requestBot(incident, client, publicUrl));
        return incident;
    }

    /** Asks the bot to leave. The incident moves to `ending` when Recall reports call_ended. */
    stop(incidentId: string): Incident {
        const incident = this.requireIncident(incidentId);
        if (incident.mode === "replay") {
            throw new LifecycleError("conflict", "A simulated incident cannot be stopped.");
        }
        if (!ACTIVE_CAPTURE_STATES.includes(incident.state)) return incident;
        if (!incident.botId) {
            throw new LifecycleError(
                "conflict",
                "Recall has not created the bot yet. Wait until it is joining, then stop it.",
            );
        }
        const { client } = this.requireLive();

        const updated = saveIncident(this.deps, incident, {
            stateDetail: "Asked the bot to leave the call",
        });
        recordActivity(this.deps, {
            incidentId,
            level: "info",
            source: "system",
            message: "Asked the bot to leave the call",
        });
        this.runInBackground(this.leave(incident.id, incident.botId, client));
        return updated;
    }

    /**
     * After a restart, finds bots for incidents left in `requesting` (the
     * server stopped between sending Create Bot and storing its response).
     * List Bots by metadata is the source of truth here: Recall only honors an
     * Idempotency-Key for an hour, so resending is not a safe default.
     */
    async reconcileRequesting(): Promise<void> {
        for (const incident of this.deps.store.listIncidentsInState("requesting")) {
            if (incident.mode !== "live") continue;
            const client = this.deps.client;
            if (!client) {
                this.fail(
                    incident.id,
                    "The server restarted before Recall confirmed a bot, and live mode is no longer configured.",
                );
                continue;
            }
            try {
                const scheduler = this.deps.runtimes.get(incident.id).scheduler;
                const [bot] = await client.listBotsByIncident(incident.id, { scheduler });
                if (bot) {
                    recordActivity(this.deps, {
                        incidentId: incident.id,
                        level: "info",
                        source: "recall",
                        message: "Found the bot Recall created before the server restarted",
                    });
                    await this.attachBot(incident.id, bot.id);
                } else {
                    this.fail(
                        incident.id,
                        "The server restarted before Recall created a bot. Start a new incident to try again.",
                    );
                }
            } catch (error) {
                this.fail(
                    incident.id,
                    `Could not check for a bot after restart: ${message(error)}`,
                );
            }
        }
    }

    /** True while a Create Bot or leave_call request (including its retry waits) is running. */
    get busy(): boolean {
        return this.background.size > 0;
    }

    /** Resolves when all background Recall calls have settled. */
    async idle(): Promise<void> {
        while (this.background.size > 0) {
            await Promise.allSettled([...this.background]);
        }
    }

    // -----------------------------------------------------------------------

    private async requestBot(incident: Incident, client: RecallClient, publicUrl: string) {
        const scheduler = this.deps.runtimes.get(incident.id).scheduler;
        try {
            const bot = await client.createBot(
                {
                    meetingUrl: incident.meetingUrl ?? "",
                    incidentId: incident.id,
                    botName: this.deps.botName,
                    publicUrl,
                    zeroDataRetention: incident.retention === "none",
                },
                { scheduler, onRetry: (notice) => this.noteRetry(incident.id, notice) },
            );
            if (!this.deps.store.getIncident(incident.id)) {
                // Deleted while the request was in flight: do not leave an
                // orphaned bot transcribing the meeting.
                await client.leaveCall(bot.id, { scheduler }).catch(() => undefined);
                return;
            }
            await this.attachBot(incident.id, bot.id);
        } catch (error) {
            this.fail(incident.id, `Could not create the bot: ${message(error)}`);
        }
    }

    /**
     * Stores the bot ID, then replays any webhooks that arrived for it before
     * this point. Recall can send bot.joining_call before the Create Bot
     * response reaches us; those events were stored as unmatched.
     */
    private async attachBot(incidentId: string, botId: string): Promise<void> {
        const incident = this.deps.store.setBotId(incidentId, botId);
        recordActivity(this.deps, {
            incidentId,
            level: "info",
            source: "recall",
            message: `Recall accepted the request (bot ${botId})`,
        });
        if (incident.state === "requesting") {
            saveIncident(this.deps, incident, {
                state: "joining",
                stateDetail: "Recall accepted the request; the bot is on its way",
            });
        }
        await this.deps.unmatched.reprocessUnmatched(botId);
    }

    private async leave(incidentId: string, botId: string, client: RecallClient) {
        const scheduler = this.deps.runtimes.get(incidentId).scheduler;
        try {
            await client.leaveCall(botId, {
                scheduler,
                onRetry: (notice) => this.noteRetry(incidentId, notice),
            });
        } catch (error) {
            // The bot already finished: nothing to stop, and call_ended/done
            // webhooks will (or did) move the incident on.
            if (error instanceof RecallApiError && error.code === "cannot_command_completed_bot") {
                return;
            }
            const incident = this.deps.store.getIncident(incidentId);
            if (!incident) return;
            saveIncident(this.deps, incident, {
                stateDetail: `Could not stop the bot: ${message(error)}`,
            });
            recordActivity(this.deps, {
                incidentId,
                level: "error",
                source: "recall",
                message: `leave_call failed: ${message(error)}`,
            });
        }
    }

    private noteRetry(incidentId: string, notice: RetryNotice): void {
        const incident = this.deps.store.getIncident(incidentId);
        if (!incident) return;
        const seconds = Math.round(notice.delayMs / 1000);
        const text = `${notice.reason}. Retrying in ${seconds} s (attempt ${notice.attempt} of ${notice.maxAttempts}).`;
        saveIncident(this.deps, incident, { stateDetail: text });
        recordActivity(this.deps, { incidentId, level: "warn", source: "recall", message: text });
    }

    private fail(incidentId: string, detail: string): void {
        const incident = this.deps.store.getIncident(incidentId);
        if (!incident || TERMINAL_STATES.includes(incident.state)) return;
        saveIncident(this.deps, incident, { state: "failed", stateDetail: detail });
        recordActivity(this.deps, {
            incidentId,
            level: "error",
            source: "recall",
            message: detail,
        });
    }

    private requireLive(): { client: RecallClient; publicUrl: string } {
        const { client, publicUrl } = this.deps;
        if (!client || !publicUrl) {
            throw new LifecycleError(
                "live_disabled",
                `Live capture is not configured. ${this.deps.liveDisabledReason ?? ""}`.trim(),
            );
        }
        return { client, publicUrl };
    }

    private requireIncident(incidentId: string): Incident {
        const incident = this.deps.store.getIncident(incidentId);
        if (!incident) throw new LifecycleError("not_found", "Incident not found.");
        return incident;
    }

    private runInBackground(work: Promise<void>): void {
        const tracked = work.catch((error) =>
            console.error("[lifecycle] background task failed", error),
        );
        this.background.add(tracked);
        void tracked.finally(() => this.background.delete(tracked));
    }
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
