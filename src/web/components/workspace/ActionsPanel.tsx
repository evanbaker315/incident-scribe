import type { ActionItem, AnalysisMode } from "../../../shared/domain";
import { ACTION_STATUS_LABELS } from "../../lib/format";
import { Claim, Quote, type EvidenceSelectionProps } from "./evidence";

interface Props extends EvidenceSelectionProps {
    actions: ActionItem[];
    analysisMode: AnalysisMode;
}

export function ActionsPanel({ actions, analysisMode, ...selection }: Props) {
    return (
        <section className="panel" aria-labelledby="actions-heading">
            <div className="panel-heading">
                <h2 id="actions-heading">Actions</h2>
                {actions.length > 0 && <span className="muted small">{actions.length}</span>}
            </div>

            {actions.length === 0 ? (
                <p className="empty">
                    {analysisMode === "none"
                        ? "Analysis is off, so action items are not extracted."
                        : "Action items appear when someone on the call takes on a task."}
                </p>
            ) : (
                <ul className="claim-list">
                    {actions.map((action) => (
                        <li key={action.id}>
                            <Claim
                                evidenceKey={`action:${action.id}`}
                                evidence={action.evidence}
                                className={action.status === "done" ? "claim-done" : ""}
                                {...selection}
                            >
                                <span className="claim-text">{action.description}</span>
                                <span className="claim-meta">
                                    <span className={action.owner ? "" : "unassigned"}>
                                        {action.owner ?? "Unassigned"}
                                    </span>
                                    <span className={`status status-action-${action.status}`}>
                                        {ACTION_STATUS_LABELS[action.status]}
                                    </span>
                                </span>
                                <Quote text={action.quote} />
                            </Claim>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}
