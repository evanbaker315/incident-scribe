import { useDeferredValue } from "react";
import { PostmortemMarkdown } from "./PostmortemMarkdown";

/**
 * Markdown on the left, the rendered document on the right (stacked on
 * narrow screens). The preview uses the same renderer as the saved document.
 * Saving and cancelling live in the page toolbar.
 */
export function PostmortemEditor({
    value,
    onChange,
}: {
    value: string;
    onChange: (value: string) => void;
}) {
    // Typing stays responsive on a long document: the preview may lag a frame.
    const preview = useDeferredValue(value);

    return (
        <div className="editor" data-testid="postmortem-editor">
            <section className="editor-pane">
                <label className="editor-pane-label" htmlFor="postmortem-markdown">
                    Markdown
                </label>
                <textarea
                    id="postmortem-markdown"
                    className="editor-input"
                    value={value}
                    onChange={(event) => onChange(event.target.value)}
                    spellCheck
                    autoFocus
                />
            </section>
            <section className="editor-pane" aria-labelledby="postmortem-preview-label">
                <h2 className="editor-pane-label" id="postmortem-preview-label">
                    Preview
                </h2>
                <div className="editor-preview">
                    <PostmortemMarkdown markdown={preview} />
                </div>
            </section>
        </div>
    );
}
