import { useCallback } from "react";
import { Link, useParams } from "react-router";
import { getIncidentDiagnostics } from "../data/client";
import { useIncident } from "../data/useIncident";
import { usePolled } from "../data/usePolled";
import {
    CreateBotCommand,
    ModelCallsTable,
    OutputsTable,
    ReconciliationCard,
    StatRow,
    StatusHistory,
    percentile,
    seconds,
} from "../components/diagnostics/DiagnosticsSections";
import { TraceView } from "../components/diagnostics/TraceView";
import { Icon } from "../components/Icon";
import { ModeBadge } from "../components/Badges";

/**
 * Developer diagnostics for one incident: the event trace first, then model
 * calls, Recall's status history, reconciliation, outputs and the Create Bot
 * request. Read-only, and redacted unless one payload is revealed.
 */
export function IncidentDiagnosticsPage() {
    const { id = "" } = useParams();
    return <IncidentDiagnostics key={id} id={id} />;
}

function IncidentDiagnostics({ id }: { id: string }) {
    const { snapshot } = useIncident(id);
    const load = useCallback((signal: AbortSignal) => getIncidentDiagnostics(id, signal), [id]);
    const { data, error, version, refresh } = usePolled(load);
    const incident = snapshot?.incident ?? null;

    return (
        <article className="diag-page">
            <div className="doc-toolbar">
                <Link to={`/incidents/${encodeURIComponent(id)}`} className="back-link">
                    <Icon name="arrowLeft" />
                    <span>Back to {incident?.title ?? "the incident"}</span>
                </Link>
                <div className="doc-toolbar-meta">
                    <h1 className="diag-title">Diagnostics</h1>
                    {incident && <ModeBadge mode={incident.mode} />}
                </div>
                <div className="postmortem-actions">
                    <button
                        type="button"
                        className="button button-secondary button-small"
                        onClick={refresh}
                    >
                        <Icon name="refresh" />
                        Refresh
                    </button>
                </div>
            </div>

            {error && <p className="form-error">{error}</p>}
            {data === null ? (
                !error && <p className="muted">Loading diagnostics…</p>
            ) : (
                <>
                    <StatRow
                        stats={[
                            {
                                label: "Speech end → webhook",
                                value: `p50 ${seconds(data.latency.p50Ms)}`,
                                detail: `p95 ${seconds(data.latency.p95Ms)} · ${data.latency.samples} lines`,
                            },
                            {
                                label: "Model latency",
                                value: `p50 ${seconds(
                                    percentile(
                                        data.modelCalls.map((c) => c.durationMs),
                                        50,
                                    ),
                                )}`,
                                detail: `p95 ${seconds(
                                    percentile(
                                        data.modelCalls.map((c) => c.durationMs),
                                        95,
                                    ),
                                )} · ${data.modelCalls.length} calls`,
                            },
                            {
                                label: "Webhooks",
                                value: String(data.webhooks.length),
                                detail: `${data.webhooks.filter((w) => w.status === "unmatched" || w.status === "failed").length} unmatched or failed`,
                            },
                        ]}
                    />

                    <TraceView
                        webhooks={data.webhooks}
                        version={version}
                        emptyMessage={
                            incident?.mode === "replay"
                                ? "No webhooks to trace. A simulated incident feeds its events straight into ingest, so nothing arrives through the webhook port. On a live call, every webhook appears here with its journey through the code."
                                : "No webhooks have arrived for this incident yet. They appear here as Recall sends them."
                        }
                    />

                    <div className="diag-grid">
                        <ModelCallsTable calls={data.modelCalls} />
                        <div className="diag-side">
                            {data.reconciliation && (
                                <ReconciliationCard summary={data.reconciliation} />
                            )}
                            <StatusHistory history={data.recallStatusHistory} />
                            <OutputsTable outputs={data.outputs} />
                        </div>
                    </div>

                    <CreateBotCommand curl={data.createBotCurl} />
                </>
            )}
        </article>
    );
}
