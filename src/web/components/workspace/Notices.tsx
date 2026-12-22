import type { IncidentSnapshot } from "../../../shared/api";
import { useCapabilities } from "../../data/useCapabilities";
import type { StreamStatus } from "../../data/useIncident";
import { configuredTargetsText } from "../../lib/outputs";
import { pluralize } from "../../lib/format";
import { Icon } from "../Icon";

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
    const { capabilities } = useCapabilities();
    // REPLAY_SEND_OUTPUTS=1: the one case where a simulation sends something.
    const replayPosts = capabilities?.outputs?.replaySendsOutputs === true;
    const behind = analysis.lastSeq - analysis.cursorSeq;
    // During a call the analyzer deliberately waits for a pause before each
    // batch, so one or two unanalyzed lines are normal. Only say something when
    // it is genuinely lagging, or when lines are still waiting after the call.
    const inCall = incident.state === "recording" || incident.state === "in_call";
    const lagging = behind > 3 || (behind > 0 && !inCall);

    const simulated = incident.mode === "replay";
    const transcriptOnly = incident.analysisMode === "none";
    const interrupted = stream === "reconnecting" || stream === "closed";
    const catchingUp = !transcriptOnly && lagging;
    if (!simulated && !transcriptOnly && !interrupted && !catchingUp && !analysis.error) {
        return null;
    }

    return (
        <div className="notices">
            {simulated && (
                <p className="alert alert-info sim-banner">
                    <Icon name="info" />
                    {replayPosts ? (
                        <span data-testid="sim-banner-outputs">
                            Simulated incident, not a live Recall connection. Nothing is sent to the
                            meeting, but updates are posted to {configuredTargetsText(capabilities)}
                            , prefixed [Simulated] (REPLAY_SEND_OUTPUTS=1).
                        </span>
                    ) : (
                        <span>
                            Simulated incident, not a live Recall connection. Nothing is sent to the
                            meeting or anywhere else.
                        </span>
                    )}
                </p>
            )}

            {transcriptOnly && (
                <p className="alert alert-info">
                    <Icon name="info" />
                    <span>
                        Transcript only. No model key is configured, so the timeline, situation and
                        actions are not generated, and catch-up messages and postmortem drafts are
                        disabled. The transcript below is still captured in full.
                    </span>
                </p>
            )}

            {stream === "reconnecting" && (
                <p className="alert alert-warn" role="status">
                    <Icon name="alert" />
                    <span>
                        Live updates interrupted. Reconnecting, then reloading the latest state…
                    </span>
                </p>
            )}
            {stream === "closed" && (
                <p className="alert alert-warn" role="status">
                    <Icon name="alert" />
                    <span>Live updates stopped. Trying to reconnect…</span>
                </p>
            )}

            {catchingUp && (
                <p className="alert alert-info" role="status">
                    <Icon name="info" />
                    <span>
                        Analysis is catching up: {pluralize(behind, "utterance")} not analyzed yet.
                    </span>
                </p>
            )}
            {analysis.error && (
                <p className="alert alert-error" role="alert">
                    <Icon name="error" />
                    <span>Analysis error: {analysis.error}</span>
                </p>
            )}
        </div>
    );
}
