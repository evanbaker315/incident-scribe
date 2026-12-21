import { useState } from "react";
import type { AnalysisMode, TimelineEntry } from "../../../shared/domain";
import { HYPOTHESIS_LABELS, KIND_LABELS, formatTime, pluralize } from "../../lib/format";
import { Claim, Quote, type EvidenceSelectionProps } from "./evidence";

interface Props extends EvidenceSelectionProps {
    entries: TimelineEntry[];
    analysisMode: AnalysisMode;
}

export function TimelinePanel({ entries, analysisMode, ...selection }: Props) {
    const [showReplaced, setShowReplaced] = useState(false);

    const sorted = [...entries].sort(
        (a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id),
    );
    const replacedCount = sorted.filter((entry) => entry.supersededBy !== null).length;
    // Replaced entries stay in place when shown, so the history reads in order.
    const visible = showReplaced ? sorted : sorted.filter((entry) => entry.supersededBy === null);

    return (
        <section className="panel" aria-labelledby="timeline-heading">
            <div className="panel-heading">
                <h2 id="timeline-heading">Timeline</h2>
                {replacedCount > 0 && (
                    <button
                        type="button"
                        className="link-button small"
                        aria-pressed={showReplaced}
                        onClick={() => setShowReplaced(!showReplaced)}
                    >
                        {showReplaced
                            ? "Hide replaced entries"
                            : `Show ${pluralize(replacedCount, "replaced entry", "replaced entries")}`}
                    </button>
                )}
            </div>

            {visible.length === 0 ? (
                <p className="empty">
                    {analysisMode === "none"
                        ? "Analysis is off, so no timeline is built. The transcript is still captured."
                        : "Timeline entries appear as the call is analyzed."}
                </p>
            ) : (
                <ol className="timeline">
                    {visible.map((entry) => (
                        <TimelineItem key={entry.id} entry={entry} {...selection} />
                    ))}
                </ol>
            )}
        </section>
    );
}

function TimelineItem({ entry, ...selection }: { entry: TimelineEntry } & EvidenceSelectionProps) {
    const replaced = entry.supersededBy !== null;
    return (
        <li className={`timeline-item kind-${entry.kind} ${replaced ? "is-replaced" : ""}`}>
            <time className="timeline-time" dateTime={entry.occurredAt}>
                {formatTime(entry.occurredAt)}
            </time>
            <Claim evidenceKey={`timeline:${entry.id}`} evidence={entry.evidence} {...selection}>
                <span className="claim-meta">
                    <span className="kind">{KIND_LABELS[entry.kind]}</span>
                    {entry.hypothesisStatus && (
                        <span className={`status status-hypothesis-${entry.hypothesisStatus}`}>
                            {HYPOTHESIS_LABELS[entry.hypothesisStatus]}
                        </span>
                    )}
                    {replaced && <span className="status">Replaced by {entry.supersededBy}</span>}
                </span>
                <span className="claim-text">{entry.summary}</span>
                {entry.speaker && <span className="speaker">{entry.speaker}</span>}
                {!replaced && <Quote text={entry.quote} />}
            </Claim>
        </li>
    );
}
