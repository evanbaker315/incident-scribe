import { useState } from "react";
import { Link } from "react-router";
import type {
    IncidentDiagnostics,
    ModelCallSummary,
    OutputDeliverySummary,
    ReconciliationSummary,
} from "../../../shared/api";
import { formatTime, pluralize } from "../../lib/format";
import { Icon } from "../Icon";

/** The smaller diagnostics sections, shared by the incident and global pages. */

export function percentile(values: number[], p: number): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1] ?? null;
}

export function seconds(ms: number | null): string {
    return ms === null ? "–" : `${(ms / 1000).toFixed(1)} s`;
}

export interface Stat {
    label: string;
    value: string;
    detail?: string;
}

export function StatRow({ stats }: { stats: Stat[] }) {
    return (
        <dl className="diag-stats">
            {stats.map((stat) => (
                <div key={stat.label} className="card diag-stat">
                    <dt>{stat.label}</dt>
                    <dd>
                        <span className="diag-stat-value">{stat.value}</span>
                        {stat.detail && <span className="diag-stat-detail">{stat.detail}</span>}
                    </dd>
                </div>
            ))}
        </dl>
    );
}

const PURPOSE_LABELS: Record<ModelCallSummary["purpose"], string> = {
    analyze: "Analysis",
    narrative: "Postmortem",
    answer: "@scribe answer",
    check: "Startup check",
};

export function ModelCallsTable({
    calls,
    showIncident = false,
}: {
    calls: ModelCallSummary[];
    showIncident?: boolean;
}) {
    const durations = calls.map((call) => call.durationMs);
    const failed = calls.filter((call) => call.outcome !== "ok").length;
    return (
        <section className="card diag-card" aria-labelledby="model-calls-heading">
            <div className="diag-card-heading">
                <h2 id="model-calls-heading">Model calls</h2>
                <span className="panel-count" data-testid="model-call-latency">
                    {pluralize(calls.length, "call")} · p50 {seconds(percentile(durations, 50))} ·
                    p95 {seconds(percentile(durations, 95))}
                </span>
                {failed > 0 && (
                    <span className="status status-warn diag-card-action">{failed} failed</span>
                )}
            </div>
            <p className="diag-note">
                Purpose, timing and tokens only. Prompts and replies are never stored.
            </p>
            {calls.length === 0 ? (
                <p className="empty diag-empty">No model calls yet.</p>
            ) : (
                <div className="table-scroll">
                    <table className="data-table" data-testid="model-calls">
                        <thead>
                            <tr>
                                <th scope="col">Started</th>
                                {showIncident && <th scope="col">Incident</th>}
                                <th scope="col">Purpose</th>
                                <th scope="col">Model</th>
                                <th scope="col" className="num">
                                    Duration
                                </th>
                                <th scope="col" className="num">
                                    Tokens in / out
                                </th>
                                <th scope="col">Outcome</th>
                            </tr>
                        </thead>
                        <tbody>
                            {[...calls].reverse().map((call) => (
                                <tr key={call.id}>
                                    <td>
                                        <time dateTime={call.startedAt}>
                                            {formatTime(call.startedAt)}
                                        </time>
                                    </td>
                                    {showIncident && (
                                        <td>
                                            {call.incidentId ? (
                                                <Link
                                                    className="mono"
                                                    to={`/incidents/${encodeURIComponent(call.incidentId)}/diagnostics`}
                                                >
                                                    {call.incidentId}
                                                </Link>
                                            ) : (
                                                <span className="muted">None</span>
                                            )}
                                        </td>
                                    )}
                                    <td>{PURPOSE_LABELS[call.purpose]}</td>
                                    <td className="mono">{call.model}</td>
                                    <td className="num mono">{seconds(call.durationMs)}</td>
                                    <td className="num mono">
                                        {call.inputTokens ?? "–"} / {call.outputTokens ?? "–"}
                                    </td>
                                    <td>
                                        <OutcomePill call={call} />
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </section>
    );
}

function OutcomePill({ call }: { call: ModelCallSummary }) {
    if (call.outcome === "ok") return <span className="status status-complete">OK</span>;
    const label = call.outcome === "refusal" ? "Refused" : "Error";
    return (
        <span className="status status-level-error">
            {label}
            {call.errorClass && <span className="mono">{call.errorClass}</span>}
        </span>
    );
}

export function StatusHistory({
    history,
}: {
    history: IncidentDiagnostics["recallStatusHistory"];
}) {
    return (
        <section className="card diag-card" aria-labelledby="status-history-heading">
            <div className="diag-card-heading">
                <h2 id="status-history-heading">Recall bot status</h2>
                <span className="panel-count">{pluralize(history.length, "change")}</span>
            </div>
            {history.length === 0 ? (
                <p className="empty diag-empty">No bot status webhooks received.</p>
            ) : (
                <ol className="status-history">
                    {history.map((entry, index) => (
                        <li key={index}>
                            <time dateTime={entry.at}>{formatTime(entry.at)}</time>
                            <span className="mono">{entry.code}</span>
                            {entry.subCode && <span className="mono muted">{entry.subCode}</span>}
                        </li>
                    ))}
                </ol>
            )}
        </section>
    );
}

export function ReconciliationCard({ summary }: { summary: ReconciliationSummary }) {
    const rows: [string, string][] = [
        ["Captured live", pluralize(summary.capturedLive, "utterance")],
        [
            "Stored transcript",
            summary.storedTranscript === null
                ? "Not available"
                : pluralize(summary.storedTranscript, "utterance"),
        ],
        ["Recovered", pluralize(summary.recovered, "utterance")],
        ["Possible duplicates", String(summary.possibleDuplicates)],
    ];
    return (
        <section className="card diag-card" aria-labelledby="reconciliation-heading">
            <div className="diag-card-heading">
                <h2 id="reconciliation-heading">Transcript reconciliation</h2>
                <span className="status diag-card-action">
                    {summary.status.replaceAll("_", " ")}
                </span>
            </div>
            <dl className="reconciliation">
                {rows.map(([label, value]) => (
                    <div key={label}>
                        <dt>{label}</dt>
                        <dd className="mono">{value}</dd>
                    </div>
                ))}
            </dl>
            {summary.rebuilt && (
                <p className="trace-step is-ok reconciliation-done">
                    <span className="trace-mark">
                        <Icon name="check" size={14} />
                    </span>
                    <span className="trace-label">Incident timeline rebuilt</span>
                </p>
            )}
            {summary.reason && <p className="diag-note">{summary.reason}</p>}
        </section>
    );
}

const OUTPUT_STATUS_CLASS: Record<OutputDeliverySummary["status"], string> = {
    pending: "status",
    delivered: "status status-complete",
    failed: "status status-level-error",
    ambiguous: "status status-warn",
};

export function OutputsTable({ outputs }: { outputs: OutputDeliverySummary[] }) {
    return (
        <section className="card diag-card" aria-labelledby="outputs-heading">
            <div className="diag-card-heading">
                <h2 id="outputs-heading">Slack and Discord</h2>
                <span className="panel-count">
                    {pluralize(outputs.length, "delivery", "deliveries")}
                </span>
            </div>
            {outputs.length === 0 ? (
                <p className="empty diag-empty">Nothing was posted to Slack or Discord.</p>
            ) : (
                <div className="table-scroll">
                    <table className="data-table">
                        <thead>
                            <tr>
                                <th scope="col">Created</th>
                                <th scope="col">Target</th>
                                <th scope="col">Event</th>
                                <th scope="col">Status</th>
                                <th scope="col" className="num">
                                    Attempts
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {outputs.map((output) => (
                                <tr key={output.id} title={output.lastError ?? undefined}>
                                    <td>
                                        <time dateTime={output.createdAt}>
                                            {formatTime(output.createdAt)}
                                        </time>
                                    </td>
                                    <td>{output.target === "slack" ? "Slack" : "Discord"}</td>
                                    <td className="mono">{output.event}</td>
                                    <td>
                                        <span className={OUTPUT_STATUS_CLASS[output.status]}>
                                            {output.status}
                                        </span>
                                    </td>
                                    <td className="num mono">{output.attempts}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </section>
    );
}

export function CreateBotCommand({ curl }: { curl: string | null }) {
    const [copyStatus, setCopyStatus] = useState<string | null>(null);

    async function copy() {
        if (!curl) return;
        try {
            await navigator.clipboard.writeText(curl);
            setCopyStatus("Copied.");
        } catch {
            setCopyStatus("The browser blocked clipboard access. Select the text instead.");
        }
    }

    return (
        <section className="card diag-card" aria-labelledby="curl-heading">
            <div className="diag-card-heading">
                <h2 id="curl-heading">Create Bot request</h2>
                {curl && (
                    <button
                        type="button"
                        className="button button-secondary button-small diag-card-action"
                        onClick={() => void copy()}
                    >
                        <Icon name="copy" />
                        Copy curl
                    </button>
                )}
                <span className="sr-only" role="status">
                    {copyStatus}
                </span>
            </div>
            {curl ? (
                <>
                    <p className="diag-note">
                        The request this incident sent, with <code>$RECALL_API_KEY</code>,{" "}
                        <code>$MEETING_URL</code> and <code>$PUBLIC_URL</code> in place of secrets
                        and meeting details. Set them in your shell before running it.
                        {copyStatus && <span className="copy-status"> {copyStatus}</span>}
                    </p>
                    <pre className="code-block" tabIndex={0} data-testid="create-bot-curl">
                        {curl}
                    </pre>
                </>
            ) : (
                <p className="empty diag-empty">Simulated incidents do not create a Recall bot.</p>
            )}
        </section>
    );
}
