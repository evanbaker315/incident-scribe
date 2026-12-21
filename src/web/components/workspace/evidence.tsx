import type { ReactNode } from "react";
import type { IncidentSnapshot } from "../../../shared/api";

/**
 * Evidence linking: every generated claim cites the utterance IDs it came
 * from. Selecting a claim highlights those utterances in the transcript so a
 * reader can check the claim against what was actually said.
 *
 * The selection stores only a key, and the cited IDs are looked up from the
 * current snapshot. If analysis revises the claim while it is selected, the
 * highlight follows the new evidence instead of showing stale IDs.
 */
export type EvidenceKey = `timeline:${string}` | `action:${string}` | "root-cause";

export interface EvidenceTarget {
    label: string;
    utteranceIds: string[];
}

export function findEvidence(snapshot: IncidentSnapshot, key: EvidenceKey): EvidenceTarget | null {
    if (key === "root-cause") {
        const rootCause = snapshot.situation?.rootCause;
        return rootCause ? { label: "Root cause", utteranceIds: rootCause.evidence } : null;
    }
    const [kind, id] = key.split(":") as ["timeline" | "action", string];
    if (kind === "timeline") {
        const entry = snapshot.timeline.find((candidate) => candidate.id === id);
        return entry ? { label: `Timeline entry ${entry.id}`, utteranceIds: entry.evidence } : null;
    }
    const action = snapshot.actions.find((candidate) => candidate.id === id);
    return action ? { label: `Action ${action.id}`, utteranceIds: action.evidence } : null;
}

export interface EvidenceSelectionProps {
    selectedKey: EvidenceKey | null;
    onSelect: (key: EvidenceKey) => void;
}

interface ClaimProps extends EvidenceSelectionProps {
    evidenceKey: EvidenceKey;
    evidence: string[];
    className?: string;
    /** Shown on the same line as the evidence refs, e.g. who said it. */
    footer?: ReactNode;
    children: ReactNode;
}

/**
 * A generated claim. With evidence it is a toggle button; without any (for
 * example an unknown root cause) it is plain content, because there is
 * nothing to show.
 */
export function Claim({
    evidenceKey,
    evidence,
    selectedKey,
    onSelect,
    className = "",
    footer,
    children,
}: ClaimProps) {
    if (evidence.length === 0) {
        return (
            <div className={`claim ${className}`}>
                {children}
                {footer && <span className="evidence-refs">{footer}</span>}
            </div>
        );
    }
    const selected = selectedKey === evidenceKey;
    return (
        <button
            type="button"
            className={`claim claim-linked ${selected ? "claim-selected" : ""} ${className}`}
            aria-pressed={selected}
            onClick={() => onSelect(evidenceKey)}
        >
            {children}
            <span className="evidence-refs">
                {footer}
                <span className="evidence-label">{selected ? "Showing evidence" : "Evidence"}</span>
                {evidence.map((id) => (
                    <span key={id} className="ref-chip">
                        {id}
                    </span>
                ))}
            </span>
        </button>
    );
}

/** Verbatim words from the call. Rendered as a quotation so it never reads as the model's own words. */
export function Quote({ text }: { text: string | null }) {
    if (!text) return null;
    return <q className="quote">{text}</q>;
}
