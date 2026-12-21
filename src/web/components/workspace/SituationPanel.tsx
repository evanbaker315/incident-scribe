import type { AnalysisMode, Situation } from "../../../shared/domain";
import { ROOT_CAUSE_LABELS, formatTime } from "../../lib/format";
import { Claim, Quote, type EvidenceSelectionProps } from "./evidence";

interface Props extends EvidenceSelectionProps {
    situation: Situation | null;
    analysisMode: AnalysisMode;
}

export function SituationPanel({ situation, analysisMode, ...selection }: Props) {
    return (
        <section className="panel" aria-labelledby="situation-heading">
            <div className="panel-heading">
                <h2 id="situation-heading">Current situation</h2>
                {situation && (
                    <span className="panel-count">
                        Updated{" "}
                        <time dateTime={situation.updatedAt}>
                            {formatTime(situation.updatedAt)}
                        </time>
                    </span>
                )}
            </div>

            {situation === null ? (
                <p className="empty">
                    {analysisMode === "none"
                        ? "Analysis is off for this incident, so there is no situation summary."
                        : "A situation summary appears once the first part of the call has been analyzed."}
                </p>
            ) : (
                <SituationBody situation={situation} {...selection} />
            )}
        </section>
    );
}

function SituationBody({
    situation,
    ...selection
}: { situation: Situation } & EvidenceSelectionProps) {
    const { rootCause } = situation;
    return (
        <>
            <p className="briefing">{situation.briefing}</p>

            <dl className="facts">
                <div className="fact">
                    <dt>Impact</dt>
                    <dd>{situation.impact ?? <NotEstablished />}</dd>
                </div>
                <div className="fact">
                    <dt>Mitigation</dt>
                    <dd>{situation.mitigationStatus ?? <NotEstablished />}</dd>
                </div>
                <div className="fact fact-root">
                    <dt>Root cause</dt>
                    <dd>
                        <Claim
                            evidenceKey="root-cause"
                            evidence={rootCause.evidence}
                            {...selection}
                        >
                            <span className="claim-meta">
                                <span className={`status status-root-${rootCause.status}`}>
                                    {ROOT_CAUSE_LABELS[rootCause.status]}
                                </span>
                            </span>
                            <span className="claim-text">
                                {rootCause.statement ?? "Not established on the call yet."}
                            </span>
                            <Quote text={rootCause.quote} />
                        </Claim>
                    </dd>
                </div>
            </dl>

            <h3>Open questions</h3>
            {situation.openQuestions.length === 0 ? (
                <p className="muted">None recorded.</p>
            ) : (
                <ul className="open-questions">
                    {situation.openQuestions.map((question) => (
                        <li key={question}>{question}</li>
                    ))}
                </ul>
            )}
        </>
    );
}

function NotEstablished() {
    return <span className="muted">Not established on the call yet</span>;
}
