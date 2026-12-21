import { useEffect, useRef, useState } from "react";
import type { Utterance } from "../../../shared/domain";
import { formatTime, pluralize } from "../../lib/format";
import type { EvidenceTarget } from "./evidence";

interface Props {
    utterances: Utterance[];
    /** The claim whose evidence is highlighted, if any. */
    highlight: (EvidenceTarget & { key: string }) | null;
    onClearHighlight: () => void;
    /** Shown when there is no transcript yet, since the reason depends on capture state. */
    emptyMessage: string;
}

/** How close to the bottom still counts as "following" the live transcript, in pixels. */
const FOLLOW_THRESHOLD = 48;

export function TranscriptPanel({ utterances, highlight, onClearHighlight, emptyMessage }: Props) {
    const listRef = useRef<HTMLOListElement>(null);
    const [following, setFollowing] = useState(true);

    const highlighted = new Set(highlight?.utteranceIds ?? []);
    const missing = highlight?.utteranceIds.filter(
        (id) => !utterances.some((utterance) => utterance.id === id),
    );

    // Keep the newest line in view while the reader is at the bottom. Once they
    // scroll up to read, or are inspecting evidence, new lines must not yank
    // the view away from what they are looking at.
    useEffect(() => {
        const list = listRef.current;
        if (list && following && highlight === null) list.scrollTop = list.scrollHeight;
    }, [utterances.length, following, highlight]);

    // Bring the first cited utterance into view when a claim is selected.
    // Keyed on the claim, not the evidence list, so a revision that arrives
    // while the reader is looking does not scroll them again.
    const highlightKey = highlight?.key ?? null;
    useEffect(() => {
        if (highlightKey === null) return;
        const first = listRef.current?.querySelector(".utterance.is-evidence");
        const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        first?.scrollIntoView({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
    }, [highlightKey]);

    function onScroll() {
        const list = listRef.current;
        if (!list) return;
        setFollowing(list.scrollHeight - list.scrollTop - list.clientHeight < FOLLOW_THRESHOLD);
    }

    function jumpToLatest() {
        onClearHighlight();
        setFollowing(true);
    }

    return (
        <section className="panel transcript-panel" aria-labelledby="transcript-heading">
            <div className="panel-heading">
                <h2 id="transcript-heading">Transcript</h2>
                {utterances.length > 0 && (
                    <span className="muted small">{pluralize(utterances.length, "line")}</span>
                )}
            </div>

            {highlight && (
                <div className="evidence-bar" role="status">
                    <span>
                        <strong>{highlight.label}</strong> cites{" "}
                        {pluralize(highlight.utteranceIds.length, "utterance")}
                        {missing && missing.length > 0 && (
                            <> ({missing.join(", ")} not in the transcript yet)</>
                        )}
                    </span>
                    <button type="button" className="link-button" onClick={onClearHighlight}>
                        Clear
                    </button>
                </div>
            )}

            {utterances.length === 0 ? (
                <p className="empty">{emptyMessage}</p>
            ) : (
                <ol
                    ref={listRef}
                    className={`transcript ${highlight ? "has-highlight" : ""}`}
                    onScroll={onScroll}
                    tabIndex={0}
                    aria-label="Live transcript"
                >
                    {utterances.map((utterance) => (
                        <li
                            key={utterance.id}
                            className={`utterance ${highlighted.has(utterance.id) ? "is-evidence" : ""}`}
                        >
                            <span className="utterance-meta">
                                <span className="speaker">{utterance.speaker}</span>
                                <time dateTime={utterance.startedAt}>
                                    {formatTime(utterance.startedAt)}
                                </time>
                                <span className="utterance-id">{utterance.id}</span>
                            </span>
                            <span className="utterance-text">{utterance.text}</span>
                        </li>
                    ))}
                </ol>
            )}

            {!following && utterances.length > 0 && (
                <button type="button" className="button jump-latest" onClick={jumpToLatest}>
                    Jump to latest
                </button>
            )}
        </section>
    );
}
