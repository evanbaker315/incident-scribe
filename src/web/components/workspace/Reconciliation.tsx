import type { IncidentSnapshot, ReconciliationSummary } from "../../../shared/api";
import { formatTime, pluralize } from "../../lib/format";
import { Icon } from "../Icon";

/**
 * Post-call transcript reconciliation (src/server/incidents/reconcile.ts).
 *
 * The app cannot list webhooks it never received, so recovery is shown as a
 * comparison of what was captured live with Recall's stored transcript.
 */

/** Marks a transcript line filled in from Recall's stored transcript after the call. */
export function RecoveredPill() {
    return (
        <span
            className="pill pill-recovered"
            title="This line never arrived live. It was filled in from Recall's stored transcript after the call."
        >
            Recovered after the call
        </span>
    );
}

export function ReconciliationPanel({ snapshot }: { snapshot: IncidentSnapshot }) {
    const summary = snapshot.reconciliation;
    // Replays have no stored transcript; nothing to show there.
    if (!summary || summary.status === "not_run" || snapshot.incident.mode !== "live") {
        return null;
    }

    return (
        <section
            className="panel reconciliation-panel"
            aria-labelledby="reconciliation-heading"
            data-testid="reconciliation-panel"
        >
            <div className="panel-heading">
                <h2 id="reconciliation-heading">Transcript reconciliation</h2>
                <span className="panel-count">
                    {summary.status === "running" ? (
                        "Comparing…"
                    ) : summary.finishedAt ? (
                        <time dateTime={summary.finishedAt}>{formatTime(summary.finishedAt)}</time>
                    ) : null}
                </span>
            </div>
            <Body summary={summary} snapshot={snapshot} />
        </section>
    );
}

function Body({
    summary,
    snapshot,
}: {
    summary: ReconciliationSummary;
    snapshot: IncidentSnapshot;
}) {
    if (summary.status === "running") {
        return (
            <p className="muted reconciliation-note" role="status">
                Comparing the live transcript with Recall's stored copy.
            </p>
        );
    }
    if (summary.status === "skipped") {
        return <p className="muted reconciliation-note">{summary.reason ?? "Not attempted."}</p>;
    }

    return (
        <>
            <dl className="reconciliation-counts">
                <div>
                    <dt>Captured live</dt>
                    <dd>{pluralize(summary.capturedLive, "utterance")}</dd>
                </div>
                <div>
                    <dt>Stored transcript</dt>
                    <dd>
                        {summary.storedTranscript === null
                            ? "Unavailable"
                            : summary.storedWords != null
                              ? `${pluralize(summary.storedWords, "word")} in ${pluralize(summary.storedTranscript, "run")}`
                              : pluralize(summary.storedTranscript, "run")}
                    </dd>
                </div>
                <div className="reconciliation-recovered">
                    <dt>Recovered</dt>
                    <dd>{pluralize(summary.recovered, "utterance")}</dd>
                </div>
                {summary.possibleDuplicates > 0 && (
                    <div>
                        <dt>Possible duplicates</dt>
                        <dd title="Too short to be a line, or overlapping a line already captured from the same speaker, so not added">
                            {pluralize(summary.possibleDuplicates, "skipped", "skipped")}
                        </dd>
                    </div>
                )}
            </dl>
            <Outcome summary={summary} snapshot={snapshot} />
        </>
    );
}

function Outcome({
    summary,
    snapshot,
}: {
    summary: ReconciliationSummary;
    snapshot: IncidentSnapshot;
}) {
    if (summary.status === "failed") {
        return (
            <p className="reconciliation-check is-warn">
                <Icon name="alert" size={14} />
                {summary.reason ?? "Reconciliation failed."} The live transcript is unchanged.
            </p>
        );
    }
    if (summary.recovered === 0) {
        return (
            <p className="reconciliation-check is-done">
                <Icon name="check" size={14} />
                Nothing was missing from the live transcript.
            </p>
        );
    }

    const { postmortem, analysis } = snapshot;
    const regenerated =
        postmortem !== null &&
        postmortem.source !== "edited" &&
        postmortem.coversThroughSeq >= analysis.lastSeq &&
        postmortem.analysisRevision >= analysis.revision;

    return (
        <ul className="reconciliation-checks">
            <li className={`reconciliation-check ${summary.rebuilt ? "is-done" : "is-warn"}`}>
                <Icon name={summary.rebuilt ? "check" : "alert"} size={14} />
                {summary.rebuilt
                    ? "Incident timeline rebuilt"
                    : (summary.reason ?? "Incident timeline not rebuilt")}
            </li>
            {postmortem?.source === "edited" ? (
                <li className="reconciliation-check is-pending">
                    <Icon name="info" size={14} />
                    Postmortem kept as edited; regenerate it to include the recovered lines
                </li>
            ) : regenerated ? (
                <li className="reconciliation-check is-done">
                    <Icon name="check" size={14} />
                    Postmortem regenerated
                </li>
            ) : (
                <li className="reconciliation-check is-pending">
                    <Icon name="info" size={14} />
                    Postmortem not yet updated
                </li>
            )}
        </ul>
    );
}
