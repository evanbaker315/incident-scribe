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
    STATE_LABELS,
    STOPPABLE_STATES,
    chatStatusLabel,
    formatDateTime,
} from "../../lib/format";
import { useMutation } from "../../lib/useMutation";
import { Avatar } from "../Avatar";
import { ModeBadge, SeverityBadge, stateTone } from "../Badges";
import { RecallMediaControl, ZdrPill } from "../ZeroDataRetention";
import { Icon } from "../Icon";
import { PostmortemFlags } from "../PostmortemFlags";
import { OutputsStrip } from "./OutputsStrip";

/**
 * Title, capture state and the controls that act on the bot. Mutation results
 * are not merged here: the new state arrives on the stream like every other
 * change (see useIncident).
 */
export function IncidentHeader({ snapshot }: { snapshot: IncidentSnapshot }) {
    const { incident } = snapshot;
    return (
        <header className="card status-strip">
            <div className="strip-top">
                <div className="incident-title">
                    <h1>{incident.title}</h1>
                    <p className="incident-meta">
                        <SeverityBadge severity={incident.severity} />
                        {/* A simulated incident says so in the notice above the title. */}
                        {incident.mode === "live" && <ModeBadge mode={incident.mode} />}
                        <ZdrPill incident={incident} />
                        <span className="meta-service">{incident.service ?? "No service set"}</span>
                        <span className="muted">
                            Opened{" "}
                            <time dateTime={incident.createdAt}>
                                {formatDateTime(incident.createdAt)}
                            </time>
                        </span>
                    </p>
                </div>
                <CaptureState incident={incident} />
                <Link
                    to={`/incidents/${encodeURIComponent(incident.id)}/diagnostics`}
                    className="button button-quiet button-small"
                >
                    <Icon name="pulse" />
                    Diagnostics
                </Link>
                {DELETABLE_STATES.includes(incident.state) && (
                    <DeleteIncident incident={incident} />
                )}
            </div>

            {incident.state === "waiting_room" && <AdmitCallout detail={incident.stateDetail} />}

            <div className="strip-bottom">
                <Participants
                    participants={snapshot.participants}
                    ended={CAPTURE_OVER.includes(incident.state)}
                />
                <PostmortemStatus incident={incident} postmortem={snapshot.postmortem} />
                <CaptureControls incident={incident} />
            </div>

            <OutputsStrip snapshot={snapshot} />
        </header>
    );
}

/** The large capture chip. Keyed by state so a change cross-fades instead of snapping. */
function CaptureState({ incident }: { incident: Incident }) {
    // While waiting, the detail is the admit instruction, shown in the callout below.
    const detail = incident.state === "waiting_room" ? null : incident.stateDetail;
    return (
        <div className="capture-state">
            <span
                key={incident.state}
                className={`capture-chip tone-${stateTone(incident.state)}`}
                data-testid="capture-chip"
            >
                <span className="capture-dot" aria-hidden="true" />
                {STATE_LABELS[incident.state]}
            </span>
            {detail && <span className="capture-detail">{detail}</span>}
        </div>
    );
}

/**
 * Google Meet holds the bot in the waiting room until a host admits it. This
 * is the one moment the app needs something from a person, so it is loud.
 */
function AdmitCallout({ detail }: { detail: string | null }) {
    const botName = detail?.match(/admit '(.+?)'/)?.[1];
    return (
        <div className="admit-callout" role="status">
            <Icon name="alert" size={18} />
            <div>
                <strong>
                    {botName ? `Admit '${botName}' in Google Meet` : "Admit the bot in Google Meet"}
                </strong>
                <span>
                    {!botName && detail ? `${detail}. ` : ""}The bot is in the waiting room. The
                    transcript starts after a host lets it in.
                </span>
            </div>
        </div>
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
            <RecallMediaControl incident={incident} />
            {incident.mode === "live" && STOPPABLE_STATES.includes(incident.state) && (
                <button
                    type="button"
                    className="button button-danger button-small"
                    onClick={() => void stop.run()}
                    disabled={stop.pending}
                >
                    <Icon name="stop" />
                    {stop.pending ? "Stopping…" : "Stop capture"}
                </button>
            )}
            <button
                type="button"
                className="button button-secondary button-small"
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
                <Icon name="send" />
                {catchup.pending ? "Sending…" : "Send catch-up now"}
            </button>
            <label className="switch switch-small">
                <input
                    type="checkbox"
                    role="switch"
                    checked={incident.autoCatchup}
                    disabled={toggle.pending || analysisOff}
                    onChange={(event) => void toggle.run(event.target.checked)}
                    data-testid="auto-catchup"
                />
                <span className="switch-track" aria-hidden="true" />
                <span>Auto catch-up for late joiners</span>
            </label>

            {lastCatchup && !catchup.pending && (
                <p className="control-note" role="status">
                    Catch-up {chatStatusLabel(lastCatchup)}.
                </p>
            )}
            {error && (
                <p className="form-error" role="alert">
                    <Icon name="error" />
                    {error}
                </p>
            )}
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
                className="button button-quiet button-small"
                onClick={() => setConfirming(true)}
            >
                <Icon name="trash" />
                Delete incident
            </button>
        );
    }
    return (
        <span className="delete-confirm">
            <span className="delete-question">Delete the transcript and record from this app?</span>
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
                className="button button-secondary button-small"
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

/** Deleting is offered only when no bot is, or could still be, in the call. */
const DELETABLE_STATES: readonly Incident["state"][] = ["created", "completed", "failed"];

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

    const names = [
        ...people.map((p) => (p.isHost ? `${p.name} (host)` : p.name)),
        ...bots.map((p) => `${p.name} (bot)`),
    ];

    // Initials keep the strip to one line at screen-share sizes. The names
    // follow as text where there is room, and in full in the tooltip and for
    // screen readers.
    return (
        <div className="strip-group participants" title={names.join(", ") || undefined}>
            <h2 className="strip-label">{ended ? "Seen in the call" : "In the call"}</h2>
            {present.length === 0 ? (
                <p className="strip-empty">Nobody yet.</p>
            ) : (
                <>
                    <ul className="avatar-stack">
                        {people.map((participant) => (
                            <li key={participant.id} title={participant.name}>
                                <Avatar name={participant.name} size="sm" />
                                <span className="sr-only">
                                    {participant.name}
                                    {participant.isHost && " (host)"}
                                </span>
                            </li>
                        ))}
                        {bots.map((participant) => (
                            <li
                                key={participant.id}
                                className="participant-bot"
                                title={`${participant.name} (bot)`}
                            >
                                <span className="avatar avatar-sm avatar-bot" aria-hidden="true">
                                    <Icon name="bot" size={14} />
                                </span>
                                <span className="sr-only">{participant.name} (bot)</span>
                            </li>
                        ))}
                    </ul>
                    <span className="people-names" aria-hidden="true">
                        {names.join(", ")}
                    </span>
                </>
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
        <div className="strip-group postmortem-status">
            <h2 className="strip-label">Postmortem</h2>
            {postmortem ? (
                <p className="postmortem-line">
                    <Link to={`/incidents/${incident.id}/postmortem`} className="postmortem-link">
                        <Icon name="file" />
                        Draft revision {postmortem.revision}
                    </Link>{" "}
                    <PostmortemFlags postmortem={postmortem} />
                </p>
            ) : (
                <p className="strip-empty">
                    {analysisOff ? "Not available without model analysis." : "No draft yet."}
                </p>
            )}
            <button
                type="button"
                className="button button-secondary button-small"
                onClick={() => void regenerate.run()}
                disabled={regenerate.pending || analysisOff}
            >
                <Icon name="refresh" />
                {regenerate.pending
                    ? "Writing draft…"
                    : postmortem?.source === "edited"
                      ? "Regenerate as a new draft"
                      : postmortem
                        ? "Regenerate"
                        : "Generate draft"}
            </button>
            {regenerate.error && (
                <p className="form-error" role="alert">
                    <Icon name="error" />
                    {regenerate.error}
                </p>
            )}
        </div>
    );
}
