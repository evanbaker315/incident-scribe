import type { Postmortem } from "../../shared/domain";
import { Icon } from "./Icon";

/** Used by the workspace and the postmortem page so both describe a draft the same way. */
export function PostmortemFlags({ postmortem }: { postmortem: Postmortem }) {
    return (
        <span className="flags">
            {postmortem.source === "edited" && (
                <span className="status status-edited">
                    <Icon name="pencil" size={12} />
                    Edited
                </span>
            )}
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
            {postmortem.stale &&
                (postmortem.source === "edited" ? (
                    // An edit is never replaced automatically, so say what is waiting.
                    <span className="status status-warn">Newer call data is available</span>
                ) : (
                    <span className="status status-warn">
                        Stale: newer transcript or analysis exists
                    </span>
                ))}
        </span>
    );
}
