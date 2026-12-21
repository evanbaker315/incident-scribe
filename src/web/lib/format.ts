import type {
    ActionStatus,
    ChatMessage,
    HypothesisStatus,
    IncidentState,
    RootCauseStatus,
    TimelineKind,
} from "../../shared/domain";

const timeFormat = new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
});

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
});

/** Clock time for transcript lines and timeline entries, in the viewer's time zone. */
export function formatTime(iso: string): string {
    return timeFormat.format(new Date(iso));
}

export function formatDateTime(iso: string): string {
    return dateTimeFormat.format(new Date(iso));
}

// Capture states describe what the bot is doing, not whether the incident is
// resolved, so the labels avoid words like "done" or "closed".
export const STATE_LABELS: Record<IncidentState, string> = {
    created: "Not started",
    requesting: "Requesting bot",
    joining: "Joining call",
    waiting_room: "Waiting for admission",
    in_call: "In call, not recording yet",
    recording: "Recording",
    ending: "Call ended, finishing analysis",
    finalizing: "Writing postmortem",
    completed: "Capture complete",
    failed: "Capture failed",
};

/** States in which the bot is in, or on its way into, the call and can be asked to leave. */
export const STOPPABLE_STATES: readonly IncidentState[] = [
    "joining",
    "waiting_room",
    "in_call",
    "recording",
];

/** A catch-up is posted to the meeting chat, so the bot has to be in the call. */
export const CATCHUP_STATES: readonly IncidentState[] = ["in_call", "recording"];

export const KIND_LABELS: Record<TimelineKind, string> = {
    observation: "Observation",
    hypothesis: "Hypothesis",
    decision: "Decision",
    mitigation_attempt: "Mitigation attempt",
    mitigation_result: "Mitigation result",
};

export const HYPOTHESIS_LABELS: Record<HypothesisStatus, string> = {
    open: "Open",
    confirmed: "Confirmed",
    ruled_out: "Ruled out",
};

export const ROOT_CAUSE_LABELS: Record<RootCauseStatus, string> = {
    unknown: "Unknown",
    suspected: "Suspected",
    confirmed: "Confirmed",
};

export const ACTION_STATUS_LABELS: Record<ActionStatus, string> = {
    open: "Open",
    in_progress: "In progress",
    done: "Done",
};

export const CHAT_KIND_LABELS: Record<ChatMessage["kind"], string> = {
    notice: "Capture notice",
    catchup: "Catch-up",
    answer: "Answer",
    participant: "Participant message",
};

/**
 * "accepted" only means Recall took the send request. Saying "sent" or
 * "delivered" here would claim more than the app knows.
 */
export function chatStatusLabel(message: ChatMessage): string {
    switch (message.status) {
        case "received":
            return "received";
        case "accepted":
            return "accepted by Recall";
        case "seen":
            return "seen in chat";
        case "failed":
            return `failed: ${message.error ?? "no reason given"}`;
        case "simulated":
            return "simulated, nothing sent";
    }
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
    return `${count} ${count === 1 ? singular : plural}`;
}
