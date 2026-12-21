import { Children, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import { Icon } from "../Icon";

/**
 * Renders postmortem Markdown: the document view, older revisions and the
 * editor's live preview all use this, so the preview matches what is saved.
 *
 * react-markdown ignores raw HTML by default. Model output and edits are
 * untrusted, so keep it that way.
 */
export function PostmortemMarkdown({ markdown }: { markdown: string }) {
    return (
        <div className="markdown">
            <Markdown components={MARKDOWN_COMPONENTS}>{markdown}</Markdown>
        </div>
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
