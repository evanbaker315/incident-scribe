import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { Incident } from "../../shared/domain";
import { errorMessage, listIncidents, startReplay } from "../data/client";
import { useCapabilities } from "../data/useCapabilities";
import { ModeBadge, SeverityBadge, StateLabel } from "../components/Badges";
import { Icon } from "../components/Icon";
import { NewIncidentForm } from "../components/NewIncidentForm";
import { formatDateTime, pluralize } from "../lib/format";
import { configuredTargetsText } from "../lib/outputs";
import { useMutation } from "../lib/useMutation";

export function IncidentListPage() {
    const navigate = useNavigate();
    const { capabilities } = useCapabilities();
    const replay = useMutation(() => startReplay());

    async function runReplay() {
        const incident = await replay.run();
        if (incident) await navigate(`/incidents/${incident.id}`);
    }

    return (
        <div className="home">
            <section className="hero" aria-labelledby="hero-heading">
                <h1 id="hero-heading">A live scribe for incident response.</h1>
                <p className="hero-sub">
                    Turn incident calls into evidence-backed timelines, responder briefings, and
                    postmortem drafts.
                </p>
            </section>

            <section className="start-grid" aria-label="Start an incident">
                <div className="card start-card replay-card">
                    <div className="start-card-heading">
                        <h2>Try the simulated incident</h2>
                        <p className="muted">
                            Runs a scripted payments outage, with simulated Recall events and model
                            responses, through the same pipeline as a live call. Nothing joins a
                            real meeting and no chat messages are sent.
                            {capabilities?.outputs?.replaySendsOutputs &&
                                ` Updates are posted to ${configuredTargetsText(capabilities)}, prefixed [Simulated].`}
                        </p>
                    </div>
                    <TimelinePreview />
                    <div className="form-actions">
                        <button
                            type="button"
                            className="button button-primary button-large"
                            onClick={runReplay}
                            disabled={replay.pending}
                        >
                            <Icon name="play" />
                            {replay.pending ? "Starting simulation…" : "Run simulated incident"}
                        </button>
                    </div>
                    {replay.error && (
                        <p className="form-error" role="alert">
                            <Icon name="error" />
                            {replay.error}
                        </p>
                    )}
                </div>

                <NewIncidentForm capabilities={capabilities} />
            </section>

            <IncidentList />
        </div>
    );
}

/**
 * A still of what the simulation produces, drawn with the same rail as the
 * workspace timeline. Decorative: the real entries appear once it runs.
 */
function TimelinePreview() {
    const rows = [
        {
            kind: "observation",
            label: "Observation",
            text: "Checkout error rate rose to 35%",
            ref: "U1",
        },
        {
            kind: "observation",
            label: "Observation",
            text: "p99 latency up to 4 seconds",
            ref: "U2",
        },
        { kind: "hypothesis", label: "Hypothesis", text: "Connection pool exhaustion", ref: "U4" },
        { kind: "attempt", label: "Mitigation attempt", text: "Roll back to 2.13", ref: "U7" },
        {
            kind: "result",
            label: "Mitigation result",
            text: "Rollback to 2.13 completed",
            ref: "U9",
        },
        {
            kind: "result",
            label: "Mitigation result",
            text: "Error rate back to normal",
            ref: "U10",
        },
    ];
    return (
        <ol className="preview-rail" aria-hidden="true">
            {rows.map((row) => (
                <li key={row.ref} className={`preview-row kind-${row.kind}`}>
                    <span className="rail-dot" />
                    <span className="preview-kind">{row.label}</span>
                    <span className="preview-text">{row.text}</span>
                    <span className="ref-chip">{row.ref}</span>
                </li>
            ))}
        </ol>
    );
}

function IncidentList() {
    const [incidents, setIncidents] = useState<Incident[] | null>(null);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        const controller = new AbortController();
        listIncidents(controller.signal).then(setIncidents, (listError: unknown) => {
            if (!controller.signal.aborted) setError(errorMessage(listError));
        });
        return () => controller.abort();
    }, []);

    return (
        <section className="history" aria-labelledby="incidents-heading">
            <div className="section-heading">
                <h2 id="incidents-heading">Incidents</h2>
                {incidents && incidents.length > 0 && (
                    <span className="muted">{pluralize(incidents.length, "incident")}</span>
                )}
            </div>
            {error && (
                <p className="form-error" role="alert">
                    <Icon name="error" />
                    {error}
                </p>
            )}
            {incidents === null && !error && <p className="muted">Loading incidents…</p>}
            {incidents?.length === 0 && (
                <p className="empty">
                    No incidents yet. Run the simulated incident to see a full timeline build up.
                </p>
            )}
            {incidents && incidents.length > 0 && (
                <ul className="incident-rows">
                    {incidents.map((incident) => (
                        <li key={incident.id}>
                            <Link to={`/incidents/${incident.id}`} className="incident-row">
                                <span className="incident-row-title">
                                    <strong>{incident.title}</strong>
                                    <span className="muted">
                                        {incident.service ?? "No service set"}
                                    </span>
                                </span>
                                <span className="incident-row-badges">
                                    <SeverityBadge severity={incident.severity} />
                                    <ModeBadge mode={incident.mode} />
                                </span>
                                <StateLabel state={incident.state} />
                                <time className="incident-row-time" dateTime={incident.createdAt}>
                                    {formatDateTime(incident.createdAt)}
                                </time>
                            </Link>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}
