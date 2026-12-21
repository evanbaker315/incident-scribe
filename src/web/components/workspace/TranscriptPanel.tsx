import { useEffect, useRef, useState } from "react";
import type { Caption } from "../../../shared/api";
import type { Utterance } from "../../../shared/domain";
import { formatTime, pluralize } from "../../lib/format";
import { inSpokenOrder } from "../../lib/spokenOrder";
import { Avatar } from "../Avatar";
import { Icon } from "../Icon";
import type { EvidenceTarget } from "./evidence";
import { RecoveredPill } from "./Reconciliation";

interface Props {
    utterances: Utterance[];
    /** The claim whose evidence is highlighted, if any. */
    highlight: (EvidenceTarget & { key: string }) | null;
    onClearHighlight: () => void;
    /** Shown when there is no transcript yet, since the reason depends on capture state. */
    emptyMessage: string;
    /** In-progress speech, replaced by the final utterance when it lands. */
    captions: Caption[];
    /** Whether the call is being recorded, which is when captions can appear. */
    live: boolean;
}

/** How close to the bottom still counts as "following" the live transcript, in pixels. */
const FOLLOW_THRESHOLD = 48;

export function TranscriptPanel({
    utterances,
    highlight,
    onClearHighlight,
    emptyMessage,
    captions,
    live,
}: Props) {
    const listRef = useRef<HTMLOListElement>(null);
    const [following, setFollowing] = useState(true);

    const highlighted = new Set(highlight?.utteranceIds ?? []);
    const missing = highlight?.utteranceIds.filter(
        (id) => !utterances.some((utterance) => utterance.id === id),
    );

    // Keep the newest line in view while the reader is at the bottom. Once they
    // scroll up to read, or are inspecting evidence, new lines must not yank
    // the view away from what they are looking at. A growing caption shrinks
    // the list, so it counts as new content too.
    useEffect(() => {
        const list = listRef.current;
        if (list && following && highlight === null) list.scrollTop = list.scrollHeight;
    }, [utterances.length, following, highlight, captions, live]);

    // Bring the first cited utterance into view when a claim is selected.
    // Keyed on the claim, not the evidence list, so a revision that arrives
    // while the reader is looking does not scroll them again.
    const highlightKey = highlight?.key ?? null;
    useEffect(() => {
        if (highlightKey === null) return;
        const list = listRef.current;
        const first = list?.querySelector<HTMLElement>(".utterance.is-evidence");
        if (!list || !first) return;
        const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches
            ? "auto"
            : "smooth";
        // Scroll the transcript itself, not the page: scrollIntoView would also
        // move the window and push the workspace header out of view.
        const top = first.offsetTop - (list.clientHeight - first.offsetHeight) / 2;
        list.scrollTo({ top, behavior });
        // On stacked layouts the transcript may be partly off screen; bring the
        // panel's top (heading and evidence bar) into view along with it.
        const rect = list.getBoundingClientRect();
        if (rect.top < 0 || rect.bottom > window.innerHeight) {
            list.closest("section")?.scrollIntoView({ block: "start", behavior });
        }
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
                    <span className="panel-count">{pluralize(utterances.length, "line")}</span>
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
                    {inSpokenOrder(utterances).map((utterance) => (
                        <li
                            key={utterance.id}
                            className={`utterance ${highlighted.has(utterance.id) ? "is-evidence" : ""} ${utterance.source === "recovered" ? "is-recovered" : ""}`}
                        >
                            <Avatar name={utterance.speaker} />
                            <span className="utterance-body">
                                <span className="utterance-meta">
                                    <span className="speaker">{utterance.speaker}</span>
                                    <time dateTime={utterance.startedAt}>
                                        {formatTime(utterance.startedAt)}
                                    </time>
                                    <span className="utterance-id">{utterance.id}</span>
                                </span>
                                {utterance.source === "recovered" && <RecoveredPill />}
                                <span className="utterance-text">{utterance.text}</span>
                            </span>
                        </li>
                    ))}
                </ol>
            )}

            {/* Live captions: what is being said right now, before it is final.
                The box stays up while recording so the layout does not jump
                every time someone starts or stops speaking. aria-live is off:
                announcing every revision would drown out a screen reader, and
                the final line lands in the transcript anyway. */}
            <div className="captions" hidden={!live && captions.length === 0} aria-live="off">
                {captions.length === 0 ? (
                    <p className="captions-idle">Live captions appear here while someone speaks.</p>
                ) : (
                    captions.map((caption) => (
                        <div key={caption.key} className="caption" data-testid="caption">
                            <Avatar name={caption.speaker} />
                            <span className="utterance-body">
                                <span className="utterance-meta">
                                    <span className="speaker">{caption.speaker}</span>
                                    <span className="caption-status">speaking</span>
                                </span>
                                <span className="caption-text">{caption.text}</span>
                            </span>
                        </div>
                    ))
                )}
            </div>

            {!following && utterances.length > 0 && (
                <button type="button" className="jump-latest" onClick={jumpToLatest}>
                    <Icon name="arrowDown" />
                    Jump to latest
                </button>
            )}
        </section>
    );
}
