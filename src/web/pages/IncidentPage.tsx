import { useState } from "react";
import { Link, useParams } from "react-router";
import type { IncidentSnapshot } from "../../shared/api";
import { useIncident } from "../data/useIncident";
import { ActionsPanel } from "../components/workspace/ActionsPanel";
import { ActivityPanel } from "../components/workspace/ActivityPanel";
import { IncidentHeader } from "../components/workspace/IncidentHeader";
import { Notices } from "../components/workspace/Notices";
import { ReconciliationPanel } from "../components/workspace/Reconciliation";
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
    const { snapshot, error, stream, captions } = useIncident(id);
    const [selectedKey, setSelectedKey] = useState<EvidenceKey | null>(null);
    // Which column a phone shows. Wider screens show all three and ignore it.
    const [column, setColumn] = useState<Column>("timeline");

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
    // On a phone the transcript is a separate view, so selecting a claim
    // switches to it; otherwise the highlight would happen off screen.
    function toggleEvidence(key: EvidenceKey) {
        const selecting = selectedKey !== key;
        setSelectedKey(selecting ? key : null);
        if (selecting && window.matchMedia(SINGLE_COLUMN_QUERY).matches) setColumn("transcript");
    }

    const target = selectedKey ? findEvidence(snapshot, selectedKey) : null;
    const highlight = selectedKey && target ? { key: selectedKey, ...target } : null;
    const selection = { selectedKey: highlight ? selectedKey : null, onSelect: toggleEvidence };
    const { analysisMode } = snapshot.incident;

    return (
        <div className="workspace">
            <div className="stage">
                <Notices snapshot={snapshot} stream={stream} />
                <IncidentHeader snapshot={snapshot} />

                <ColumnSwitcher current={column} onChange={setColumn} />

                <div className="workspace-columns" data-column={column}>
                    <div className="column column-situation" id="column-situation">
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
                        <ReconciliationPanel snapshot={snapshot} />
                    </div>
                    <div className="column column-timeline" id="column-timeline">
                        <TimelinePanel
                            entries={snapshot.timeline}
                            analysisMode={analysisMode}
                            {...selection}
                        />
                    </div>
                    <div className="column column-transcript" id="column-transcript">
                        <TranscriptPanel
                            utterances={snapshot.utterances}
                            highlight={highlight}
                            onClearHighlight={() => setSelectedKey(null)}
                            emptyMessage={transcriptEmptyMessage(snapshot)}
                            captions={captions}
                            live={snapshot.incident.state === "recording"}
                        />
                    </div>
                </div>
            </div>

            <ActivityPanel chat={snapshot.chat} activity={snapshot.activity} />
        </div>
    );
}

type Column = "situation" | "timeline" | "transcript";

const COLUMNS: { id: Column; label: string }[] = [
    { id: "situation", label: "Situation" },
    { id: "timeline", label: "Timeline" },
    { id: "transcript", label: "Transcript" },
];

/** Must match the single-column breakpoint in app.css. */
const SINGLE_COLUMN_QUERY = "(max-width: 719px)";

/** A segmented control that picks the visible column on a phone; hidden on wider screens. */
function ColumnSwitcher({
    current,
    onChange,
}: {
    current: Column;
    onChange: (column: Column) => void;
}) {
    return (
        <div className="segmented column-switcher" role="group" aria-label="Show column">
            {COLUMNS.map(({ id, label }) => (
                <button
                    key={id}
                    type="button"
                    className="segment"
                    aria-pressed={current === id}
                    aria-controls={`column-${id}`}
                    onClick={() => onChange(id)}
                >
                    <span>{label}</span>
                </button>
            ))}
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
