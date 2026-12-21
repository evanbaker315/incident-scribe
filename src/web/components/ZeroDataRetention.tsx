import { useState } from "react";
import type { Incident } from "../../shared/domain";
import { deleteRecallMedia } from "../data/client";
import { formatTime } from "../lib/format";
import { useMutation } from "../lib/useMutation";
import { Icon } from "./Icon";

/**
 * Recall-side retention in the dashboard: the zero-data-retention choice on
 * the new-incident form, the ZDR pill, and "Delete Recall media now".
 * What ZDR does and does not cover is in the README ("Zero data retention").
 */

/** The new-incident form's opt-in. Off by default: retained media allows post-call recovery. */
export function ZeroDataRetentionField() {
    return (
        <div className="zdr-field">
            <label className="switch">
                <input
                    name="zeroDataRetention"
                    type="checkbox"
                    role="switch"
                    aria-describedby="zdr-help"
                    data-testid="zdr-checkbox"
                />
                <span className="switch-track" aria-hidden="true" />
                <span>Zero data retention on Recall</span>
            </label>
            <p id="zdr-help" className="field-help">
                Recall won't retain recording media for this call. This app still stores the
                transcript locally and sends incident text to Anthropic.
            </p>
        </div>
    );
}

export function ZdrPill({ incident }: { incident: Incident }) {
    if (incident.retention !== "none") return null;
    return (
        <span
            className="pill pill-zdr"
            title="Zero data retention: Recall stores no recording media for this call"
            data-testid="zdr-pill"
        >
            <Icon name="shield" size={13} />
            ZDR
        </span>
    );
}

/** Recall keeps the bot's media until its 24-hour retention ends, or until deleted here. */
export function RecallMediaControl({ incident }: { incident: Incident }) {
    const [confirming, setConfirming] = useState(false);
    const [deletedAt, setDeletedAt] = useState<string | null>(null);
    const remove = useMutation(() => deleteRecallMedia(incident.id));

    const finished = incident.state === "completed" || incident.state === "failed";
    if (incident.mode !== "live" || !incident.botId || incident.retention === "none") return null;
    if (!finished) return null;

    async function onDelete() {
        const result = await remove.run();
        setConfirming(false);
        if (result) setDeletedAt(result.deletedAt);
    }

    return (
        <span className="recall-media" data-testid="recall-media">
            {deletedAt ? (
                <span className="control-note control-note-success" role="status">
                    <Icon name="check" size={14} />
                    Recall's media deleted at{" "}
                    <time dateTime={deletedAt}>{formatTime(deletedAt)}</time>
                </span>
            ) : confirming ? (
                <span className="delete-confirm">
                    <span className="delete-question">
                        Delete the recording media Recall stored for this call? This can't be
                        undone.
                    </span>
                    <button
                        type="button"
                        className="button button-small button-danger"
                        onClick={() => void onDelete()}
                        disabled={remove.pending}
                    >
                        {remove.pending ? "Deleting…" : "Delete from Recall"}
                    </button>
                    <button
                        type="button"
                        className="button button-secondary button-small"
                        onClick={() => setConfirming(false)}
                        disabled={remove.pending}
                    >
                        Cancel
                    </button>
                </span>
            ) : (
                <button
                    type="button"
                    className="button button-quiet button-small"
                    onClick={() => setConfirming(true)}
                    title="Recall keeps this call's recording media for 24 hours unless it is deleted sooner"
                >
                    <Icon name="trash" />
                    Delete Recall media now
                </button>
            )}
            {remove.error && (
                <span className="form-error" role="alert">
                    <Icon name="error" />
                    {remove.error}
                </span>
            )}
        </span>
    );
}
