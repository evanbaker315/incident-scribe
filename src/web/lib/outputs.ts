import type { Capabilities, OutputDeliverySummary } from "../../shared/api";
import type { Incident } from "../../shared/domain";

/**
 * Display helpers for the Slack and Discord outputs. The dashboard only ever
 * knows whether a target is configured and its label (e.g. "#incidents-test");
 * webhook URLs never leave the server.
 */

export type OutputTarget = OutputDeliverySummary["target"];

export const OUTPUT_TARGETS: readonly OutputTarget[] = ["slack", "discord"];

export const TARGET_NAMES: Record<OutputTarget, string> = { slack: "Slack", discord: "Discord" };

export const TARGET_ENV: Record<OutputTarget, string> = {
    slack: "SLACK_WEBHOOK_URL",
    discord: "DISCORD_WEBHOOK_URL",
};

/** "Slack (#incidents-test)", or just "Slack" without a label. */
export function targetTitle(target: OutputTarget, capabilities: Capabilities | null): string {
    const label = capabilities?.outputs?.[target].label;
    return label ? `${TARGET_NAMES[target]} (${label})` : TARGET_NAMES[target];
}

export function isConfigured(target: OutputTarget, capabilities: Capabilities | null): boolean {
    return capabilities?.outputs?.[target].configured ?? false;
}

/**
 * Where this incident posts. A live incident opted in per target when it was
 * created; a simulated one posts to every configured target only when the
 * server runs with REPLAY_SEND_OUTPUTS=1.
 */
export function postingTargets(
    incident: Incident,
    capabilities: Capabilities | null,
): OutputTarget[] {
    return OUTPUT_TARGETS.filter((target) => {
        if (!isConfigured(target, capabilities)) return false;
        if (incident.mode === "replay") return capabilities?.outputs?.replaySendsOutputs === true;
        return incident.outputs?.[target] === true;
    });
}

/** "Slack (#a) and Discord (#b)" for the configured targets. */
export function configuredTargetsText(capabilities: Capabilities | null): string {
    return OUTPUT_TARGETS.filter((target) => isConfigured(target, capabilities))
        .map((target) => targetTitle(target, capabilities))
        .join(" and ");
}
