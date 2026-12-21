import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import type { Incident, Postmortem } from "../../shared/domain";
import {
    ApiRequestError,
    errorMessage,
    listPostmortems,
    regeneratePostmortem,
    savePostmortemEdit,
} from "../data/client";
import { useIncident } from "../data/useIncident";
import { Icon } from "../components/Icon";
import { PostmortemFlags } from "../components/PostmortemFlags";
import { PostmortemEditor } from "../components/postmortem/PostmortemEditor";
import { PostmortemMarkdown } from "../components/postmortem/PostmortemMarkdown";
import { RevisionPicker } from "../components/postmortem/RevisionPicker";
import { formatDateTime } from "../lib/format";
import { useMutation } from "../lib/useMutation";

export function PostmortemPage() {
    const { id = "" } = useParams();
    // The same live hook as the workspace, so a regenerated revision shows up
    // here without a reload.
    const { snapshot, error } = useIncident(id);

    if (snapshot === null) {
        return (
            <section className="page-message">
                {error ? <p>{error}</p> : <p className="muted">Loading postmortem…</p>}
            </section>
        );
    }

    const { incident, postmortem } = snapshot;
    return (
        <article className="postmortem-page">
            {postmortem === null ? (
                <>
                    <div className="doc-toolbar">
                        <BackLink incident={incident} />
                    </div>
                    <p className="empty">
                        No postmortem draft exists yet. Generate one from the incident workspace.
                    </p>
                </>
            ) : (
                <PostmortemDocument incident={incident} latest={postmortem} />
            )}
        </article>
    );
}

function BackLink({ incident }: { incident: Incident }) {
    return (
        <Link to={`/incidents/${incident.id}`} className="back-link">
            <Icon name="arrowLeft" />
            <span>Back to {incident.title}</span>
        </Link>
    );
}

/** An edit in progress: the revision it started from and the current text. */
interface Draft {
    base: Postmortem;
    text: string;
}

function PostmortemDocument({ incident, latest }: { incident: Incident; latest: Postmortem }) {
    const revisions = useRevisions(incident.id, latest);
    // null follows the latest revision as new ones arrive over the stream.
    const [viewing, setViewing] = useState<number | null>(null);
    const [draft, setDraft] = useState<Draft | null>(null);
    const [refused, setRefused] = useState(false);

    const shown =
        (viewing !== null && revisions.list.find((r) => r.revision === viewing)) || latest;
    const isLatest = shown.revision === latest.revision;
    // Someone saved a newer revision while this edit was open (seen over the
    // stream, or refused by the server): saving would overwrite their work.
    const conflict = draft !== null && (refused || latest.revision !== draft.base.revision);
    const dirty = draft !== null && draft.text !== draft.base.markdown;

    const save = useMutation(async (edit: Draft) => {
        try {
            return await savePostmortemEdit(incident.id, {
                markdown: edit.text,
                basedOnRevision: edit.base.revision,
            });
        } catch (error) {
            if (error instanceof ApiRequestError && error.status === 409) {
                setRefused(true);
                return undefined;
            }
            throw error;
        }
    });
    const regenerate = useMutation(() => regeneratePostmortem(incident.id));

    useLeaveWarning(dirty);

    function startEditing() {
        setViewing(null);
        setRefused(false);
        setDraft({ base: latest, text: latest.markdown });
    }

    function stopEditing() {
        setDraft(null);
        setRefused(false);
    }

    function cancel() {
        if (dirty && !window.confirm("Discard your changes to the postmortem?")) return;
        stopEditing();
    }

    async function saveDraft() {
        if (!draft || conflict) return;
        const saved = await save.run(draft);
        if (saved) {
            stopEditing();
            setViewing(null);
        }
    }

    async function regenerateDraft() {
        const created = await regenerate.run();
        if (created) setViewing(null);
    }

    return (
        <>
            <div className="doc-toolbar">
                <BackLink incident={incident} />
                {draft ? (
                    <>
                        <div className="doc-toolbar-meta">
                            <p className="postmortem-meta">
                                Editing revision {draft.base.revision}. Saving creates revision{" "}
                                {draft.base.revision + 1}; the original stays in the history.
                            </p>
                        </div>
                        <div className="postmortem-actions">
                            <button
                                type="button"
                                className="button button-secondary button-small"
                                onClick={cancel}
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                className="button button-primary button-small"
                                onClick={() => void saveDraft()}
                                disabled={save.pending || conflict || !dirty}
                            >
                                <Icon name="check" />
                                {save.pending ? "Saving…" : "Save edit"}
                            </button>
                        </div>
                    </>
                ) : (
                    <>
                        <div className="doc-toolbar-meta">
                            <p className="postmortem-meta">
                                <RevisionMeta postmortem={shown} />
                            </p>
                            <PostmortemFlags postmortem={shown} />
                        </div>
                        <div className="postmortem-actions">
                            {revisions.list.length > 1 && (
                                <RevisionPicker
                                    revisions={revisions.list}
                                    latest={latest.revision}
                                    shown={shown.revision}
                                    onChange={(revision) =>
                                        setViewing(revision === latest.revision ? null : revision)
                                    }
                                />
                            )}
                            {isLatest && (
                                <button
                                    type="button"
                                    className="button button-secondary button-small"
                                    onClick={startEditing}
                                >
                                    <Icon name="pencil" />
                                    Edit
                                </button>
                            )}
                            <ExportButtons incident={incident} postmortem={shown} />
                        </div>
                    </>
                )}
            </div>

            {draft ? (
                <>
                    {conflict && (
                        <div className="alert alert-error doc-notice" role="alert">
                            <Icon name="error" />
                            <div className="doc-notice-body">
                                <p>
                                    <strong>A newer revision exists.</strong> Revision{" "}
                                    {latest.revision} was saved after the revision you are editing (
                                    {draft.base.revision}), so this edit can't be saved on top of
                                    it. Copy your text if you want to keep it, then reload.
                                </p>
                                <div className="doc-notice-actions">
                                    <CopyButton text={draft.text} label="Copy my text" />
                                    <button
                                        type="button"
                                        className="button button-secondary button-small"
                                        onClick={stopEditing}
                                    >
                                        <Icon name="refresh" />
                                        Reload latest revision
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}
                    {save.error && (
                        <p className="form-error doc-notice" role="alert">
                            <Icon name="error" />
                            {save.error}
                        </p>
                    )}
                    <PostmortemEditor
                        value={draft.text}
                        onChange={(text) => setDraft({ ...draft, text })}
                    />
                </>
            ) : (
                <>
                    {!isLatest && (
                        <div className="alert doc-notice" role="status">
                            <Icon name="history" />
                            <div className="doc-notice-body">
                                <p>
                                    Viewing revision {shown.revision} of {latest.revision}. Earlier
                                    revisions are read-only.
                                </p>
                                <div className="doc-notice-actions">
                                    <button
                                        type="button"
                                        className="link-button"
                                        onClick={() => setViewing(null)}
                                    >
                                        Show the latest revision
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}
                    {isLatest && latest.source === "edited" && (
                        <EditedNotice
                            latest={latest}
                            pending={regenerate.pending}
                            error={regenerate.error}
                            onRegenerate={() => void regenerateDraft()}
                        />
                    )}
                    {revisions.error && (
                        <p className="control-note doc-notice">
                            Could not load the revision history: {revisions.error}
                        </p>
                    )}
                    <div className="doc-sheet">
                        <p className="alert alert-info doc-review">
                            <Icon name="info" />
                            <span>
                                {shown.source === "edited"
                                    ? `Edited by a person from revision ${shown.basedOnRevision}. Parts they did not change are still generated text, so check claims against the transcript before sharing it.`
                                    : "This is a generated draft for human review. Check every claim against the transcript before sharing it."}
                            </span>
                        </p>
                        <PostmortemMarkdown markdown={shown.markdown} />
                    </div>
                </>
            )}
        </>
    );
}

function RevisionMeta({ postmortem }: { postmortem: Postmortem }) {
    if (postmortem.source === "edited") {
        return (
            <>
                Revision {postmortem.revision}, edited{" "}
                {postmortem.editedAt ? formatDateTime(postmortem.editedAt) : ""} from revision{" "}
                {postmortem.basedOnRevision}
            </>
        );
    }
    return (
        <>
            Revision {postmortem.revision}, generated {formatDateTime(postmortem.generatedAt)} by{" "}
            <span className="mono">{postmortem.model}</span>
        </>
    );
}

/**
 * The latest revision is a person's edit. Automatic drafts never replace it,
 * so this is where the person chooses to get a fresh generated draft.
 */
function EditedNotice({
    latest,
    pending,
    error,
    onRegenerate,
}: {
    latest: Postmortem;
    pending: boolean;
    error: string | null;
    onRegenerate: () => void;
}) {
    return (
        <div
            className={`alert doc-notice ${latest.stale ? "alert-warn" : ""}`}
            data-testid="edited-notice"
        >
            <Icon name={latest.stale ? "alert" : "pencil"} />
            <div className="doc-notice-body">
                {latest.stale ? (
                    <p>
                        <strong>Newer call data is available.</strong> Automatic drafts never
                        replace an edit, so your edited revision was kept.
                    </p>
                ) : (
                    <p>Edited by a person. Automatic drafts will not replace this revision.</p>
                )}
                <div className="doc-notice-actions">
                    <button
                        type="button"
                        className="button button-secondary button-small"
                        onClick={onRegenerate}
                        disabled={pending}
                    >
                        <Icon name="refresh" />
                        {pending ? "Writing draft…" : "Regenerate as a new draft"}
                    </button>
                    <span className="doc-notice-note">The edit stays in the revision history.</span>
                </div>
                {error && (
                    <p className="form-error" role="alert">
                        <Icon name="error" />
                        {error}
                    </p>
                )}
            </div>
        </div>
    );
}

function ExportButtons({ incident, postmortem }: { incident: Incident; postmortem: Postmortem }) {
    function downloadMarkdown() {
        const blob = new Blob([postmortem.markdown], { type: "text/markdown" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${slugify(incident.title)}-postmortem-r${postmortem.revision}.md`;
        link.click();
        URL.revokeObjectURL(url);
    }

    return (
        <>
            <CopyButton text={postmortem.markdown} label="Copy Markdown" />
            <button
                type="button"
                className="button button-secondary button-small"
                onClick={downloadMarkdown}
            >
                <Icon name="download" />
                Download .md
            </button>
        </>
    );
}

function CopyButton({ text, label }: { text: string; label: string }) {
    const [status, setStatus] = useState<string | null>(null);

    async function copy() {
        try {
            await navigator.clipboard.writeText(text);
            setStatus("Copied.");
        } catch {
            // Clipboard access needs a secure context and permission; download still works.
            setStatus("The browser blocked clipboard access. Use Download instead.");
        }
    }

    return (
        <>
            {status && (
                <p className="control-note" role="status">
                    {status}
                </p>
            )}
            <button
                type="button"
                className="button button-secondary button-small"
                onClick={() => void copy()}
            >
                <Icon name="copy" />
                {label}
            </button>
        </>
    );
}

/**
 * Every revision for the picker. Refetched whenever the live latest revision
 * changes; the live one is merged in so the picker never lags the stream.
 */
function useRevisions(incidentId: string, latest: Postmortem) {
    const [list, setList] = useState<Postmortem[]>([]);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        const controller = new AbortController();
        listPostmortems(incidentId, controller.signal).then(
            (revisions) => {
                setList(revisions);
                setError(null);
            },
            (fetchError: unknown) => {
                if (!controller.signal.aborted) setError(errorMessage(fetchError));
            },
        );
        return () => controller.abort();
    }, [incidentId, latest.revision, latest.stale]);

    const merged = [...list.filter((r) => r.revision !== latest.revision), latest]
        .filter((r) => r.revision <= latest.revision)
        .sort((a, b) => a.revision - b.revision);
    return { list: merged, error };
}

/** Asks before closing or reloading the tab with unsaved edits. */
function useLeaveWarning(active: boolean) {
    useEffect(() => {
        if (!active) return;
        const warn = (event: BeforeUnloadEvent) => event.preventDefault();
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [active]);
}

function slugify(text: string): string {
    const slug = text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    return slug || "incident";
}
