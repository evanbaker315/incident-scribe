import type { IncidentSnapshot } from "../../../shared/api";
import type { StreamStatus } from "../../data/useIncident";
import { pluralize } from "../../lib/format";

/**
 * Conditions that change how everything else on the page should be read.
 * They sit at the top of the page, above the title, so nobody reads a
 * simulated or degraded incident as a normal live one.
 */
export function Notices({
    snapshot,
    stream,
}: {
    snapshot: IncidentSnapshot;
    stream: StreamStatus;
}) {
    const { incident, analysis } = snapshot;
    const behind = analysis.lastSeq - analysis.cursorSeq;

    return (
        <div className="notices">
            {incident.mode === "replay" && (
                <p className="banner banner-simulation">
                    Simulation — not a live Recall connection. No chat messages are sent.
                </p>
            )}

            {incident.analysisMode === "none" && (
                <p className="banner banner-info">
                    Transcript only. No model key is configured, so the timeline, situation and
                    actions are not generated, and catch-up messages and postmortem drafts are
                    disabled. The transcript below is still captured in full.
                </p>
            )}

            {stream === "reconnecting" && (
                <p className="notice notice-warn" role="status">
                    Live updates interrupted. Reconnecting, then reloading the latest state…
                </p>
            )}
            {stream === "closed" && (
                <p className="notice notice-warn" role="status">
                    Live updates stopped. Reload the page to reconnect.
                </p>
            )}

            {incident.analysisMode !== "none" && behind > 0 && (
                <p className="notice notice-info" role="status">
                    Analysis is behind by {pluralize(behind, "utterance")}.
                </p>
            )}
            {analysis.error && (
                <p className="notice notice-error" role="alert">
                    Analysis error: {analysis.error}
                </p>
            )}
        </div>
    );
}
