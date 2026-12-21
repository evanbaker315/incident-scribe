import { getGlobalDiagnostics } from "../data/client";
import { usePolled } from "../data/usePolled";
import {
    ModelCallsTable,
    OutputsTable,
    StatRow,
} from "../components/diagnostics/DiagnosticsSections";
import { TraceView } from "../components/diagnostics/TraceView";
import { Icon } from "../components/Icon";

/**
 * Diagnostics across every incident: recent webhooks (including ones that
 * matched no incident), signature rejections, model calls and outputs.
 */
export function DiagnosticsPage() {
    const { data, error, version, refresh } = usePolled(getGlobalDiagnostics);

    return (
        <article className="diag-page">
            <div className="doc-toolbar">
                <div className="diag-toolbar-title">
                    <Icon name="pulse" size={18} />
                    <h1 className="diag-title">Diagnostics</h1>
                    <span className="muted">All incidents, most recent first</span>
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
                                label: "Recent webhooks",
                                value: String(data.webhooks.length),
                                detail: "the latest 200 across all incidents",
                            },
                            {
                                label: "Unmatched",
                                value: String(data.unmatchedCount),
                                detail: "for bots this app did not create, or not yet linked",
                            },
                            {
                                label: "Signatures rejected",
                                value: String(
                                    data.signatureRejections.realtime +
                                        data.signatureRejections.status,
                                ),
                                detail: `real-time ${data.signatureRejections.realtime} · status ${data.signatureRejections.status}`,
                            },
                        ]}
                    />
                    <TraceView
                        webhooks={data.webhooks}
                        version={version}
                        showIncident
                        emptyMessage="No webhooks received yet. Start a live incident and each webhook Recall sends appears here. Simulated incidents do not use the webhook port."
                    />
                    <ModelCallsTable calls={data.modelCalls} showIncident />
                    <OutputsTable outputs={data.outputs} />
                </>
            )}
        </article>
    );
}
