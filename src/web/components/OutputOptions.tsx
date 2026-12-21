import type { Capabilities } from "../../shared/api";
import { OUTPUT_TARGETS, TARGET_ENV, isConfigured, targetTitle } from "../lib/outputs";

/**
 * The per-incident opt-in for Slack and Discord on New incident. Both start
 * unchecked: posting to a shared channel is something each incident chooses.
 * A target the server has no webhook for is shown disabled, with the setting
 * that turns it on.
 */
export function OutputOptions({ capabilities }: { capabilities: Capabilities | null }) {
    return (
        <fieldset className="field output-options" data-testid="output-options">
            <legend className="field-label">
                Post updates <span className="optional">(optional)</span>
            </legend>
            {OUTPUT_TARGETS.map((target) => {
                const configured = isConfigured(target, capabilities);
                const reasonId = `output-${target}-reason`;
                return (
                    <div key={target} className="check-row">
                        <label className="check">
                            <input
                                type="checkbox"
                                name={target === "slack" ? "postToSlack" : "postToDiscord"}
                                disabled={!configured}
                                aria-describedby={configured ? undefined : reasonId}
                                data-testid={`post-to-${target}`}
                            />
                            <span>Post updates to {targetTitle(target, capabilities)}</span>
                        </label>
                        {!configured && (
                            <span id={reasonId} className="check-hint">
                                Not configured. Set {TARGET_ENV[target]} in .env to enable it.
                            </span>
                        )}
                    </div>
                );
            })}
            <p className="check-hint">
                Recording started, each catch-up, and the postmortem draft once. Best-effort: a post
                can occasionally be missing or doubled.
            </p>
        </fieldset>
    );
}
