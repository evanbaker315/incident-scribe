import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { Incident } from "../../shared/domain";
import { errorMessage, listIncidents, startReplay } from "../data/client";
import { useCapabilities } from "../data/useCapabilities";
import { ModeBadge, SeverityBadge, StateLabel } from "../components/Badges";
import { NewIncidentForm } from "../components/NewIncidentForm";
import { formatDateTime } from "../lib/format";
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
        <div className="list-page">
            <section className="start-panel" aria-labelledby="start-heading">
                <h1 id="start-heading">Start an incident</h1>

                <div className="replay-callout">
                    <div>
                        <h2>Try it without credentials</h2>
                        <p>
                            Runs a recorded payments outage through the same pipeline as a live
                            call. Nothing joins a real meeting and no chat messages are sent.
                        </p>
                    </div>
                    <button
                        type="button"
                        className="button button-primary"
                        onClick={runReplay}
                        disabled={replay.pending}
                    >
                        {replay.pending ? "Starting simulation…" : "Run simulated incident"}
                    </button>
                    {replay.error && (
                        <p className="form-error" role="alert">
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
        <section className="incident-list" aria-labelledby="incidents-heading">
            <h2 id="incidents-heading">Incidents</h2>
            {error && <p className="form-error">{error}</p>}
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
                                <time className="muted" dateTime={incident.createdAt}>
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
