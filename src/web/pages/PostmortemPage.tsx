import { useState } from "react";
import Markdown from "react-markdown";
import { Link, useParams } from "react-router";
import type { Incident, Postmortem } from "../../shared/domain";
import { useIncident } from "../data/useIncident";
import { PostmortemFlags } from "../components/PostmortemFlags";
import { formatDateTime } from "../lib/format";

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
            <p>
                <Link to={`/incidents/${incident.id}`}>Back to {incident.title}</Link>
            </p>
            {postmortem === null ? (
                <p className="empty">
                    No postmortem draft exists yet. Generate one from the incident workspace.
                </p>
            ) : (
                <PostmortemDocument incident={incident} postmortem={postmortem} />
            )}
        </article>
    );
}

function PostmortemDocument({
    incident,
    postmortem,
}: {
    incident: Incident;
    postmortem: Postmortem;
}) {
    const [copyStatus, setCopyStatus] = useState<string | null>(null);

    async function copyMarkdown() {
        try {
            await navigator.clipboard.writeText(postmortem.markdown);
            setCopyStatus("Copied.");
        } catch {
            // Clipboard access needs a secure context and permission; download still works.
            setCopyStatus("The browser blocked clipboard access. Use Download instead.");
        }
    }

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
            <header className="postmortem-header">
                <div>
                    <p className="postmortem-meta">
                        Revision {postmortem.revision}, generated{" "}
                        {formatDateTime(postmortem.generatedAt)} by {postmortem.model}
                    </p>
                    <PostmortemFlags postmortem={postmortem} />
                </div>
                <div className="postmortem-actions">
                    <button type="button" className="button" onClick={copyMarkdown}>
                        Copy Markdown
                    </button>
                    <button type="button" className="button" onClick={downloadMarkdown}>
                        Download .md
                    </button>
                    {copyStatus && (
                        <p className="small muted" role="status">
                            {copyStatus}
                        </p>
                    )}
                </div>
            </header>

            <p className="banner banner-info">
                This is a generated draft for human review. Check every claim against the transcript
                before sharing it.
            </p>

            {/* react-markdown ignores raw HTML by default. Model output is untrusted, so keep it that way. */}
            <div className="markdown">
                <Markdown>{postmortem.markdown}</Markdown>
            </div>
        </>
    );
}

function slugify(text: string): string {
    const slug = text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    return slug || "incident";
}
