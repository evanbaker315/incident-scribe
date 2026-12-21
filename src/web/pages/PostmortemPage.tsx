import { Children, useState, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import { Link, useParams } from "react-router";
import type { Incident, Postmortem } from "../../shared/domain";
import { useIncident } from "../data/useIncident";
import { Icon } from "../components/Icon";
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
                <PostmortemDocument incident={incident} postmortem={postmortem} />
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
            <div className="doc-toolbar">
                <BackLink incident={incident} />
                <div className="doc-toolbar-meta">
                    <p className="postmortem-meta">
                        Revision {postmortem.revision}, generated{" "}
                        {formatDateTime(postmortem.generatedAt)} by{" "}
                        <span className="mono">{postmortem.model}</span>
                    </p>
                    <PostmortemFlags postmortem={postmortem} />
                </div>
                <div className="postmortem-actions">
                    {copyStatus && (
                        <p className="control-note" role="status">
                            {copyStatus}
                        </p>
                    )}
                    <button
                        type="button"
                        className="button button-secondary button-small"
                        onClick={copyMarkdown}
                    >
                        <Icon name="copy" />
                        Copy Markdown
                    </button>
                    <button
                        type="button"
                        className="button button-secondary button-small"
                        onClick={downloadMarkdown}
                    >
                        <Icon name="download" />
                        Download .md
                    </button>
                </div>
            </div>

            <div className="doc-sheet">
                <p className="alert alert-info doc-review">
                    <Icon name="info" />
                    <span>
                        This is a generated draft for human review. Check every claim against the
                        transcript before sharing it.
                    </span>
                </p>

                {/* react-markdown ignores raw HTML by default. Model output is untrusted, so keep it that way. */}
                <div className="markdown">
                    <Markdown components={MARKDOWN_COMPONENTS}>{postmortem.markdown}</Markdown>
                </div>
            </div>
        </>
    );
}

/**
 * Typographic touches applied to the rendered text only; the Markdown that is
 * copied or downloaded is untouched. Evidence references (U4, T2, A1) become
 * mono chips, and "[ ]" / "[x]" at the start of a list item becomes a drawn
 * checkbox, since the base Markdown renderer has no task-list support.
 */
const REF_PATTERN = /\b([UTA]\d+)\b/g;

function withRefs(children: ReactNode): ReactNode {
    return Children.map(children, (child) => {
        if (typeof child !== "string") return child;
        const parts = child.split(REF_PATTERN);
        if (parts.length === 1) return child;
        return parts.map((part, index) =>
            index % 2 === 1 ? (
                <span key={index} className="ref-chip">
                    {part}
                </span>
            ) : (
                part
            ),
        );
    });
}

function TaskItem({ children }: { children?: ReactNode }) {
    const items = Children.toArray(children);
    const first = items[0];
    const match = typeof first === "string" ? /^\[( |x|X)\]\s?/.exec(first) : null;
    if (!match || typeof first !== "string") return <li>{withRefs(children)}</li>;
    const done = match[1] !== " ";
    return (
        <li className="task">
            <span
                className={`task-box ${done ? "is-done" : ""}`}
                role="img"
                aria-label={done ? "Done" : "Not done"}
            >
                {done && <Icon name="check" size={12} />}
            </span>
            <span>{withRefs([first.slice(match[0].length), ...items.slice(1)])}</span>
        </li>
    );
}

const MARKDOWN_COMPONENTS: Components = {
    p: ({ children }) => <p>{withRefs(children)}</p>,
    li: ({ children }) => <TaskItem>{children}</TaskItem>,
    strong: ({ children }) => <strong>{withRefs(children)}</strong>,
};

function slugify(text: string): string {
    const slug = text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    return slug || "incident";
}
