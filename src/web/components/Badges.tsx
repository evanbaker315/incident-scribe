import type { IncidentMode, IncidentState, Severity } from "../../shared/domain";
import { STATE_LABELS } from "../lib/format";

export function SeverityBadge({ severity }: { severity: Severity | null }) {
    if (severity === null) return <span className="badge badge-quiet">No severity</span>;
    return <span className={`badge badge-${severity.toLowerCase()}`}>{severity}</span>;
}

export function ModeBadge({ mode }: { mode: IncidentMode }) {
    return mode === "replay" ? (
        <span className="badge badge-simulated">Simulated</span>
    ) : (
        <span className="badge badge-live">Live</span>
    );
}

/** The dot color groups states: in the call, in progress, finished, failed. */
export function StateLabel({ state }: { state: IncidentState }) {
    return (
        <span className={`state state-${stateTone(state)}`}>
            <span className="state-dot" aria-hidden="true" />
            {STATE_LABELS[state]}
        </span>
    );
}

function stateTone(state: IncidentState): "recording" | "progress" | "done" | "failed" {
    switch (state) {
        case "recording":
            return "recording";
        case "completed":
            return "done";
        case "failed":
            return "failed";
        default:
            return "progress";
    }
}
