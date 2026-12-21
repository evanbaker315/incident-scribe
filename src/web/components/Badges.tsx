import type { IncidentMode, IncidentState, Severity } from "../../shared/domain";
import { STATE_LABELS } from "../lib/format";

export function SeverityBadge({ severity }: { severity: Severity | null }) {
    if (severity === null) return <span className="pill pill-neutral">No severity</span>;
    return <span className={`pill pill-${severity.toLowerCase()}`}>{severity}</span>;
}

export function ModeBadge({ mode }: { mode: IncidentMode }) {
    return mode === "replay" ? (
        <span className="pill pill-simulated">Simulated</span>
    ) : (
        <span className="pill pill-info">Live</span>
    );
}

/** The dot color groups states: recording, waiting on a person, in progress, finished, failed. */
export function StateLabel({ state }: { state: IncidentState }) {
    return (
        <span className={`state tone-${stateTone(state)}`}>
            <span className="state-dot" aria-hidden="true" />
            {STATE_LABELS[state]}
        </span>
    );
}

export type StateTone = "recording" | "waiting" | "progress" | "done" | "failed";

export function stateTone(state: IncidentState): StateTone {
    switch (state) {
        case "recording":
            return "recording";
        case "waiting_room":
            return "waiting";
        case "completed":
            return "done";
        case "failed":
            return "failed";
        default:
            return "progress";
    }
}
