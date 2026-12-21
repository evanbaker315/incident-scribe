import type { Postmortem } from "../../shared/domain";

/** Used by the workspace and the postmortem page so both describe a draft the same way. */
export function PostmortemFlags({ postmortem }: { postmortem: Postmortem }) {
    return (
        <span className="flags">
            {postmortem.complete ? (
                <span className="status status-complete">Complete</span>
            ) : (
                <span
                    className="status status-warn"
                    title={postmortem.incompleteReason ?? undefined}
                >
                    Incomplete
                    {postmortem.incompleteReason ? `: ${postmortem.incompleteReason}` : ""}
                </span>
            )}
            {postmortem.stale && (
                <span className="status status-warn">
                    Stale: newer transcript or analysis exists
                </span>
            )}
        </span>
    );
}
