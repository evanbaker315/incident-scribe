import type { Postmortem } from "../../../shared/domain";
import { formatDateTime } from "../../lib/format";

/**
 * Chooses which revision the page shows, newest first. Generated and edited
 * revisions are listed together; anything but the latest is read-only.
 */
export function RevisionPicker({
    revisions,
    latest,
    shown,
    onChange,
}: {
    revisions: Postmortem[];
    latest: number;
    shown: number;
    onChange: (revision: number) => void;
}) {
    return (
        <label className="revision-picker">
            <span className="sr-only">Revision</span>
            <select
                data-testid="revision-picker"
                value={shown}
                onChange={(event) => onChange(Number(event.target.value))}
            >
                {[...revisions].reverse().map((revision) => (
                    <option key={revision.revision} value={revision.revision}>
                        {optionLabel(revision, latest)}
                    </option>
                ))}
            </select>
        </label>
    );
}

function optionLabel(revision: Postmortem, latest: number): string {
    const edited = revision.source === "edited";
    const when = formatDateTime((edited && revision.editedAt) || revision.generatedAt);
    const kind = edited ? "Edited" : "Generated";
    return `Revision ${revision.revision} · ${kind} ${when}${revision.revision === latest ? " · Latest" : ""}`;
}
