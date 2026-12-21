import { useState } from "react";
import { Link, useNavigate } from "react-router";
import type { IncidentSnapshot } from "../../../shared/api";
import type { ChatMessage, Incident, Participant, Postmortem } from "../../../shared/domain";
import {
    deleteIncident,
    regeneratePostmortem,
    sendCatchup,
    stopCapture,
    updateIncident,
} from "../../data/client";
import {
    CATCHUP_STATES,
    STOPPABLE_STATES,
    chatStatusLabel,
    formatDateTime,
} from "../../lib/format";
import { useMutation } from "../../lib/useMutation";
import { ModeBadge, SeverityBadge, StateLabel } from "../Badges";
import { PostmortemFlags } from "../PostmortemFlags";

/**
 * Title, capture state and the controls that act on the bot. Mutation results
 * are not merged here: the new state arrives on the stream like every other
 * change (see useIncident).
 */
export function IncidentHeader({ snapshot }: { snapshot: IncidentSnapshot }) {
    const { incident } = snapshot;
    return (
        <header className="incident-header">
            <div className="incident-title">
                <h1>{incident.title}</h1>
                <p className="incident-meta">
                    <SeverityBadge severity={incident.severity} />
                    <ModeBadge mode={incident.mode} />
                    <span>{incident.service ?? "No service set"}</span>
                    <span className="muted">Opened {formatDateTime(incident.createdAt)}</span>
                </p>
            </div>

            <div className="capture">
                <p className="capture-state">
                    <StateLabel state={incident.state} />
                    {incident.stateDetail && (
                        <span className="capture-detail">{incident.stateDetail}</span>
                    )}
                </p>
                <CaptureControls incident={incident} />
            </div>

            <Participants
                participants={snapshot.participants}
                ended={CAPTURE_OVER.includes(incident.state)}
            />
            <PostmortemStatus incident={incident} postmortem={snapshot.postmortem} />
        </header>
    );
}

function CaptureControls({ incident }: { incident: Incident }) {
    const stop = useMutation(() => stopCapture(incident.id));
    const catchup = useMutation(() => sendCatchup(incident.id));
    const toggle = useMutation((autoCatchup: boolean) =>
        updateIncident(incident.id, { autoCatchup }),
    );
    const [lastCatchup, setLastCatchup] = useState<ChatMessage | null>(null);

    const analysisOff = incident.analysisMode === "none";
    const inCall = CATCHUP_STATES.includes(incident.state);

    async function onSendCatchup() {
        const message = await catchup.run();
        if (message) setLastCatchup(message);
    }

    const error = stop.error ?? catchup.error ?? toggle.error;

    return (
        <div className="capture-controls">
            {incident.mode === "live" && STOPPABLE_STATES.includes(incident.state) && (
                <button
                    type="button"
                    className="button button-danger"
                    onClick={() => void stop.run()}
                    disabled={stop.pending}
                >
                    {stop.pending ? "Stopping…" : "Stop capture"}
                </button>
            )}
            <button
                type="button"
                className="button"
                onClick={onSendCatchup}
                disabled={catchup.pending || analysisOff || !inCall}
                title={
                    analysisOff
                        ? "Catch-up needs model analysis"
                        : inCall
                          ? undefined
                          : "The bot has to be in the call to post in chat"
                }
            >
                {catchup.pending ? "Sending…" : "Send catch-up now"}
            </button>
            <label className="checkbox">
                <input
                    type="checkbox"
                    checked={incident.autoCatchup}
                    disabled={toggle.pending || analysisOff}
                    onChange={(event) => void toggle.run(event.target.checked)}
                />
                <span>Auto catch-up for late joiners</span>
            </label>

            {lastCatchup && !catchup.pending && (
                <p className="small muted" role="status">
                    Catch-up {chatStatusLabel(lastCatchup)}.
                </p>
            )}
            {error && (
                <p className="form-error" role="alert">
                    {error}
                </p>
            )}
            {(incident.state === "created" ||
                incident.state === "completed" ||
                incident.state === "failed") && <DeleteIncident incident={incident} />}
        </div>
    );
}

/**
 * Deletes the incident's local data (transcript, record, postmortem). A
 * second click confirms, so one stray click can't remove a record. Recall's
 * copy is separate and expires on its own; see the README.
 */
function DeleteIncident({ incident }: { incident: Incident }) {
    const navigate = useNavigate();
    const [confirming, setConfirming] = useState(false);
    const remove = useMutation(async () => {
        await deleteIncident(incident.id);
        navigate("/");
    });

    if (!confirming) {
        return (
            <button
                type="button"
                className="button button-small"
                onClick={() => setConfirming(true)}
            >
                Delete incident
            </button>
        );
    }
    return (
        <span className="delete-confirm">
            <span className="small">Delete the transcript and record from this app?</span>
            <button
                type="button"
                className="button button-small button-danger"
                onClick={() => void remove.run()}
                disabled={remove.pending}
            >
                {remove.pending ? "Deleting…" : "Delete permanently"}
            </button>
            <button
                type="button"
                className="button button-small"
                onClick={() => setConfirming(false)}
            >
                Cancel
            </button>
            {remove.error && (
                <span className="form-error" role="alert">
                    {remove.error}
                </span>
            )}
        </span>
    );
}

/** Once the bot has left, Recall sends no more leave events, so presence is frozen. */
const CAPTURE_OVER: readonly Incident["state"][] = ["ending", "finalizing", "completed", "failed"];

function Participants({ participants, ended }: { participants: Participant[]; ended: boolean }) {
    // Rejoining creates a new participant record, so "present" is leftAt === null.
    // After capture, list everyone who was seen instead (one entry per name).
    const present = ended
        ? [...new Map(participants.map((p) => [p.name, p])).values()]
        : participants.filter((participant) => participant.leftAt === null);
    const people = present.filter((participant) => !participant.isBot);
    const bots = present.filter((participant) => participant.isBot);

    return (
        <div className="participants">
            <h2 className="small">{ended ? "Seen in the call" : "In the call"}</h2>
            {present.length === 0 ? (
                <p className="muted small">Nobody yet.</p>
            ) : (
                <ul>
                    {people.map((participant) => (
                        <li key={participant.id}>
                            {participant.name}
                            {participant.isHost && <span className="muted"> (host)</span>}
                        </li>
                    ))}
                    {bots.map((participant) => (
                        <li key={participant.id} className="participant-bot">
                            {participant.name} (bot)
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

function PostmortemStatus({
    incident,
    postmortem,
}: {
    incident: Incident;
    postmortem: Postmortem | null;
}) {
    const regenerate = useMutation(() => regeneratePostmortem(incident.id));
    const analysisOff = incident.analysisMode === "none";

    return (
        <div className="postmortem-status">
            <h2 className="small">Postmortem</h2>
            {postmortem ? (
                <p>
                    <Link to={`/incidents/${incident.id}/postmortem`}>
                        Draft revision {postmortem.revision}
                    </Link>{" "}
                    <PostmortemFlags postmortem={postmortem} />
                </p>
            ) : (
                <p className="muted small">
                    {analysisOff ? "Not available without model analysis." : "No draft yet."}
                </p>
            )}
            <button
                type="button"
                className="button button-small"
                onClick={() => void regenerate.run()}
                disabled={regenerate.pending || analysisOff}
            >
                {regenerate.pending
                    ? "Writing draft…"
                    : postmortem
                      ? "Regenerate"
                      : "Generate draft"}
            </button>
            {regenerate.error && (
                <p className="form-error" role="alert">
                    {regenerate.error}
                </p>
            )}
        </div>
    );
}
