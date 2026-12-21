import type { AnalysisMode, TimelineEntry } from "../../../shared/domain";
import { HYPOTHESIS_LABELS, KIND_LABELS, formatTime, pluralize } from "../../lib/format";
import { Icon } from "../Icon";
import { Claim, Quote, type EvidenceSelectionProps } from "./evidence";

interface Props extends EvidenceSelectionProps {
    entries: TimelineEntry[];
    analysisMode: AnalysisMode;
}

export function TimelinePanel({ entries, analysisMode, ...selection }: Props) {
    const sorted = [...entries].sort(
        (a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id),
    );
    const current = sorted.filter((entry) => entry.supersededBy === null);
    // Replaced entries are history, not the current record. They stay
    // available, in order, behind a disclosure under the rail.
    const replaced = sorted.filter((entry) => entry.supersededBy !== null);

    return (
        <section className="panel timeline-panel" aria-labelledby="timeline-heading">
            <div className="panel-heading">
                <h2 id="timeline-heading">Timeline</h2>
                {current.length > 0 && (
                    <span className="panel-count">
                        {pluralize(current.length, "entry", "entries")}
                    </span>
                )}
            </div>

            <div className="panel-scroll">
                {current.length === 0 ? (
                    <p className="empty">
                        {analysisMode === "none"
                            ? "Analysis is off, so no timeline is built. The transcript is still captured."
                            : "Timeline entries appear as the call is analyzed."}
                    </p>
                ) : (
                    <ol className="rail">
                        {current.map((entry) => (
                            <TimelineItem key={entry.id} entry={entry} {...selection} />
                        ))}
                    </ol>
                )}

                {replaced.length > 0 && (
                    <details className="replaced">
                        <summary>
                            <Icon name="chevronDown" />
                            {pluralize(replaced.length, "replaced entry", "replaced entries")}
                        </summary>
                        <ol className="rail rail-replaced">
                            {replaced.map((entry) => (
                                <TimelineItem key={entry.id} entry={entry} {...selection} />
                            ))}
                        </ol>
                    </details>
                )}
            </div>
        </section>
    );
}

function TimelineItem({ entry, ...selection }: { entry: TimelineEntry } & EvidenceSelectionProps) {
    const replaced = entry.supersededBy !== null;
    return (
        <li className={`rail-item kind-${entry.kind} ${replaced ? "is-replaced" : ""}`}>
            <span className="rail-dot" aria-hidden="true" />
            <Claim
                evidenceKey={`timeline:${entry.id}`}
                evidence={entry.evidence}
                footer={entry.speaker && <span className="speaker">{entry.speaker}</span>}
                {...selection}
            >
                <span className="claim-meta">
                    <span className="kind">{KIND_LABELS[entry.kind]}</span>
                    {entry.hypothesisStatus && (
                        <span className={`status status-hypothesis-${entry.hypothesisStatus}`}>
                            {HYPOTHESIS_LABELS[entry.hypothesisStatus]}
                        </span>
                    )}
                    {replaced && <span className="status">Replaced by {entry.supersededBy}</span>}
                    <time className="claim-time" dateTime={entry.occurredAt}>
                        {formatTime(entry.occurredAt)}
                    </time>
                </span>
                <span className="claim-text">{entry.summary}</span>
                {!replaced && <Quote text={entry.quote} />}
            </Claim>
        </li>
    );
}
