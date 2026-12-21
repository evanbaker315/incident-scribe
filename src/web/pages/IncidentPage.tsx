import { useState } from "react";
import { Link, useParams } from "react-router";
import type { IncidentSnapshot } from "../../shared/api";
import { useIncident } from "../data/useIncident";
import { ActionsPanel } from "../components/workspace/ActionsPanel";
import { ActivityPanel } from "../components/workspace/ActivityPanel";
import { IncidentHeader } from "../components/workspace/IncidentHeader";
import { Notices } from "../components/workspace/Notices";
import { SituationPanel } from "../components/workspace/SituationPanel";
import { TimelinePanel } from "../components/workspace/TimelinePanel";
import { TranscriptPanel } from "../components/workspace/TranscriptPanel";
import { findEvidence, type EvidenceKey } from "../components/workspace/evidence";

export function IncidentPage() {
    const { id = "" } = useParams();
    // Keyed by ID so the evidence selection and scroll state reset when
    // navigating from one incident to another.
    return <IncidentWorkspace key={id} id={id} />;
}

function IncidentWorkspace({ id }: { id: string }) {
    const { snapshot, error, stream } = useIncident(id);
    const [selectedKey, setSelectedKey] = useState<EvidenceKey | null>(null);

    if (snapshot === null) {
        return (
            <section className="page-message">
                {error ? (
                    <>
                        <h1>Could not load this incident</h1>
                        <p>{error}</p>
                        <p>
                            <Link to="/">Back to incidents</Link>
                        </p>
                    </>
                ) : (
                    <p className="muted">Loading incident…</p>
                )}
            </section>
        );
    }

    // Clicking the selected claim again clears the highlight.
    function toggleEvidence(key: EvidenceKey) {
        setSelectedKey((current) => (current === key ? null : key));
    }

    const target = selectedKey ? findEvidence(snapshot, selectedKey) : null;
    const highlight = selectedKey && target ? { key: selectedKey, ...target } : null;
    const selection = { selectedKey: highlight ? selectedKey : null, onSelect: toggleEvidence };
    const { analysisMode } = snapshot.incident;

    return (
        <div className="workspace">
            <Notices snapshot={snapshot} stream={stream} />
            <IncidentHeader snapshot={snapshot} />

            <div className="workspace-columns">
                <div className="column">
                    <SituationPanel
                        situation={snapshot.situation}
                        analysisMode={analysisMode}
                        {...selection}
                    />
                    <ActionsPanel
                        actions={snapshot.actions}
                        analysisMode={analysisMode}
                        {...selection}
                    />
                </div>
                <div className="column">
                    <TimelinePanel
                        entries={snapshot.timeline}
                        analysisMode={analysisMode}
                        {...selection}
                    />
                </div>
                <div className="column column-transcript">
                    <TranscriptPanel
                        utterances={snapshot.utterances}
                        highlight={highlight}
                        onClearHighlight={() => setSelectedKey(null)}
                        emptyMessage={transcriptEmptyMessage(snapshot)}
                    />
                </div>
            </div>

            <ActivityPanel chat={snapshot.chat} activity={snapshot.activity} />
        </div>
    );
}

function transcriptEmptyMessage({ incident }: IncidentSnapshot): string {
    switch (incident.state) {
        case "created":
        case "requesting":
        case "joining":
            return "The transcript starts once the bot joins the call.";
        case "waiting_room":
            return "The bot is waiting to be admitted. The transcript starts after a host lets it in.";
        case "in_call":
            return "The bot is in the call. The transcript starts when recording begins.";
        case "recording":
            return "Recording. Lines appear here as people speak.";
        default:
            return "No transcript was captured for this incident.";
    }
}
