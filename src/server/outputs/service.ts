import type { Capabilities } from "../../shared/api";
import type { ChatMessage, Incident, Postmortem } from "../../shared/domain";
import type { Env } from "../config/env";
import type {
    IncidentReader,
    RuntimeRegistry,
    WorkflowHooks,
    WorkflowWriter,
} from "../incidents/ports";
import type { IncidentBus } from "../lib/bus";
import { isoNow, type Scheduler } from "../lib/clock";
import type {
    OutputDelivery,
    OutputDeliveryStore,
    OutputTargetName,
} from "../store/outputDeliveries";
import { DiscordTarget } from "./discord";
import { catchupMessage, postmortemMessage, recordingStartedMessage } from "./messages";
import { SlackTarget } from "./slack";
import type { OutputEvent, OutputMessage, OutputTarget } from "./target";

/**
 * Mirrors three moments of an incident to Slack and Discord, for incidents
 * that opted in:
 *
 *   stateChanged -> recording      "Incident Scribe is recording"
 *   catchupSent                    the catch-up Recall accepted for meeting chat
 *   postmortemSaved                the first complete generated draft, once
 *
 * It is one more workflow-hook listener, like the analyzer and catch-up.
 * Hooks return at once; sending happens in the background.
 *
 * Delivery is best-effort, never exactly-once. Each decision to post gets a
 * delivery key ({incidentId}:{target}:{event}:{sourceId}) in
 * output_deliveries, so a repeated app event (a retried webhook, a
 * regenerated postmortem) never queues a second send. But if Slack or
 * Discord accepts a message and the response is lost, this app cannot know:
 * that delivery is marked "ambiguous" and is not retried automatically. A
 * person can choose "Send again", accepting a possible duplicate.
 */

/** The first attempt plus three retries on 429, 5xx or a connection that never opened. */
const MAX_ATTEMPTS = 4;
const BACKOFF_BASE_MS = 1000;
/** A Retry-After longer than this is treated as a failure rather than waited out. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** A manual action that cannot be done; the API maps it to 404 or 409. */
export class OutputActionError extends Error {
    constructor(
        readonly code: "not_found" | "conflict",
        message: string,
    ) {
        super(message);
        this.name = "OutputActionError";
    }
}

export interface OutputServiceDeps {
    store: IncidentReader & Pick<WorkflowWriter, "addActivity">;
    bus: IncidentBus;
    runtimes: RuntimeRegistry;
    deliveries: OutputDeliveryStore;
    /** Only the configured targets. */
    targets: OutputTarget[];
    /** REPLAY_SEND_OUTPUTS=1. Replay incidents post to every configured target only then. */
    replaySendsOutputs: boolean;
    /**
     * Timers for retry waits. These are network back-off, not incident
     * logic, so they do not use a replay's virtual clock, which stops when
     * playback ends. Tests pass a VirtualScheduler.
     */
    retryScheduler: Pick<Scheduler, "setTimer">;
}

/** The targets configured in .env. URLs stay inside the target objects. */
export function createOutputTargets(env: Env): OutputTarget[] {
    const options = { timeoutMs: REQUEST_TIMEOUT_MS };
    const targets: OutputTarget[] = [];
    if (env.SLACK_WEBHOOK_URL) {
        targets.push(new SlackTarget(env.SLACK_WEBHOOK_URL, env.SLACK_LABEL ?? null, options));
    }
    if (env.DISCORD_WEBHOOK_URL) {
        targets.push(
            new DiscordTarget(env.DISCORD_WEBHOOK_URL, env.DISCORD_LABEL ?? null, options),
        );
    }
    return targets;
}

export function deliveryKey(
    incidentId: string,
    target: OutputTargetName,
    event: OutputEvent,
    sourceId: string,
): string {
    return `${incidentId}:${target}:${event}:${sourceId}`;
}

export class OutputService implements Partial<WorkflowHooks> {
    private readonly background = new Set<Promise<void>>();

    constructor(private readonly deps: OutputServiceDeps) {}

    /** For /api/health: whether each target is configured, and its label. Never the URL. */
    capabilities(): NonNullable<Capabilities["outputs"]> {
        const describe = (name: OutputTargetName) => {
            const target = this.target(name);
            return { configured: target !== null, label: target?.label ?? null };
        };
        return {
            slack: describe("slack"),
            discord: describe("discord"),
            replaySendsOutputs: this.deps.replaySendsOutputs && this.deps.targets.length > 0,
        };
    }

    // -----------------------------------------------------------------------
    // Workflow hooks
    // -----------------------------------------------------------------------

    stateChanged(incidentId: string, incident: Incident): void {
        if (incident.state !== "recording") return;
        // One "recording" post per incident, however often the state is re-entered.
        this.queue(incident, "start", recordingStartedMessage(incident));
    }

    catchupSent(incidentId: string, message: ChatMessage): void {
        const incident = this.deps.store.getIncident(incidentId);
        if (incident) this.queue(incident, message.id, catchupMessage(incident, message));
    }

    postmortemSaved(incidentId: string, postmortem: Postmortem): void {
        // Only the first complete, model-generated draft is posted on its own.
        // Regenerations and edits share the "first" key, so they are skipped;
        // "Post postmortem again" exists for those.
        if ((postmortem.source ?? "generated") !== "generated" || !postmortem.complete) return;
        const incident = this.deps.store.getIncident(incidentId);
        if (incident) this.queue(incident, "first", postmortemMessage(incident, postmortem));
    }

    // -----------------------------------------------------------------------
    // Manual actions (dashboard)
    // -----------------------------------------------------------------------

    /** Posts the latest postmortem revision again, once per revision and target. */
    postPostmortemAgain(incidentId: string): OutputDelivery[] {
        const incident = this.deps.store.getIncident(incidentId);
        if (!incident) throw new OutputActionError("not_found", "Incident not found.");
        const targets = this.deps.targets.filter((t) => this.enabled(incident, t.name));
        if (targets.length === 0) {
            throw new OutputActionError(
                "conflict",
                "This incident is not set to post to Slack or Discord.",
            );
        }
        const postmortem = this.deps.store.getLatestPostmortem(incidentId);
        if (!postmortem) throw new OutputActionError("conflict", "There is no postmortem yet.");

        const sourceId = `revision-${postmortem.revision}`;
        this.queue(incident, sourceId, postmortemMessage(incident, postmortem));
        // Includes rows queued earlier for the same revision; a failed or
        // ambiguous one is retried with Send again, not here.
        return targets
            .map((t) =>
                this.deps.deliveries.getByKey(
                    deliveryKey(incident.id, t.name, "postmortem", sourceId),
                ),
            )
            .filter((d): d is OutputDelivery => d !== null);
    }

    /**
     * "Send again" for a failed or ambiguous delivery: sends the stored body
     * unchanged. For an ambiguous one this may post a duplicate; the person
     * asking has decided that is better than a missing update.
     */
    sendAgain(deliveryId: number): OutputDelivery {
        const existing = this.deps.deliveries.get(deliveryId);
        if (!existing) throw new OutputActionError("not_found", "Delivery not found.");
        const target = this.target(existing.target);
        if (!target) {
            throw new OutputActionError(
                "conflict",
                `${targetTitle(existing.target)} is not configured.`,
            );
        }
        const reopened = this.deps.deliveries.reopen(deliveryId, this.isoNow(existing.incidentId));
        if (!reopened) {
            throw new OutputActionError(
                "conflict",
                `Only a failed or ambiguous delivery can be sent again (this one is ${existing.status}).`,
            );
        }
        this.run(this.deliver(reopened, target));
        return reopened;
    }

    list(incidentId?: string): OutputDelivery[] {
        return this.deps.deliveries.list(incidentId);
    }

    /** At startup: anything still pending was interrupted mid-send. */
    recoverInterrupted(): void {
        this.deps.deliveries.markInterruptedAmbiguous(new Date().toISOString());
    }

    /** True while a send (or its retry wait) is in progress. */
    get busy(): boolean {
        return this.background.size > 0;
    }

    async idle(): Promise<void> {
        while (this.background.size > 0) await Promise.allSettled([...this.background]);
    }

    // -----------------------------------------------------------------------

    /** Replay posts only with REPLAY_SEND_OUTPUTS=1; live incidents only if they opted in. */
    private enabled(incident: Incident, target: OutputTargetName): boolean {
        if (incident.mode === "replay") return this.deps.replaySendsOutputs;
        return incident.outputs?.[target] === true;
    }

    private queue(incident: Incident, sourceId: string, message: OutputMessage): void {
        for (const target of this.deps.targets) {
            if (!this.enabled(incident, target.name)) continue;
            const delivery = this.deps.deliveries.insertIfNew({
                incidentId: incident.id,
                target: target.name,
                event: message.event,
                deliveryKey: deliveryKey(incident.id, target.name, message.event, sourceId),
                payload: target.render(message),
                at: this.isoNow(incident.id),
            });
            // Already decided earlier (a repeated event): do not send again.
            if (delivery) this.run(this.deliver(delivery, target));
        }
    }

    private async deliver(delivery: OutputDelivery, target: OutputTarget): Promise<void> {
        const { deliveries } = this.deps;
        let attempts = delivery.attempts;
        for (;;) {
            const outcome = await target.send(delivery.payload);
            attempts++;
            const at = this.isoNow(delivery.incidentId);

            if (outcome.kind === "delivered") {
                deliveries.recordAttempt(delivery.id, "delivered", null, at);
                return;
            }
            if (outcome.kind === "ambiguous" || outcome.kind === "failed") {
                const saved = deliveries.recordAttempt(
                    delivery.id,
                    outcome.kind,
                    outcome.error,
                    at,
                );
                if (saved) this.report(saved, outcome.kind);
                return;
            }

            // Retryable: 429, 5xx, or the connection never opened.
            const delayMs = outcome.retryAfterMs ?? BACKOFF_BASE_MS * 2 ** (attempts - 1);
            const outOfAttempts = attempts - delivery.attempts >= MAX_ATTEMPTS;
            if (outOfAttempts || delayMs > MAX_RETRY_AFTER_MS) {
                const reason = outOfAttempts
                    ? `${outcome.error}. Gave up after ${MAX_ATTEMPTS} attempts.`
                    : `${outcome.error}. Asked to wait ${Math.round(delayMs / 1000)} s; not retrying.`;
                const saved = deliveries.recordAttempt(delivery.id, "failed", reason, at);
                if (saved) this.report(saved, "failed");
                return;
            }
            const saved = deliveries.recordAttempt(
                delivery.id,
                "pending",
                `${outcome.error}. Retrying in ${Math.ceil(delayMs / 1000)} s.`,
                at,
            );
            // The incident (and with it this row) was deleted.
            if (!saved) return;
            await new Promise<void>((resolve) =>
                this.deps.retryScheduler.setTimer(delayMs, resolve),
            );
        }
    }

    /** Failures and ambiguous outcomes go to the incident's activity log. */
    private report(delivery: OutputDelivery, kind: "failed" | "ambiguous"): void {
        const target = this.target(delivery.target);
        const where = `${targetTitle(delivery.target)}${target?.label ? ` (${target.label})` : ""}`;
        const what = EVENT_NAMES[delivery.event as OutputEvent] ?? delivery.event;
        const message =
            kind === "failed"
                ? `${where}: the ${what} post failed. ${delivery.lastError ?? ""}`
                : `${where}: no response to the ${what} post, so it may or may not have been posted. Check the channel; use Send again if it is missing.`;
        const item = this.deps.store.addActivity({
            incidentId: delivery.incidentId,
            level: kind === "failed" ? "error" : "warn",
            source: "system",
            message: message.trim(),
        });
        this.deps.bus.publish(delivery.incidentId, { type: "activity", item });
    }

    private target(name: OutputTargetName): OutputTarget | null {
        return this.deps.targets.find((t) => t.name === name) ?? null;
    }

    private isoNow(incidentId: string): string {
        return isoNow(this.deps.runtimes.get(incidentId).scheduler);
    }

    private run(work: Promise<void>): void {
        const tracked = work.catch((error: unknown) =>
            console.error(
                "[outputs] delivery failed",
                error instanceof Error ? error.name : "unknown error",
            ),
        );
        this.background.add(tracked);
        void tracked.finally(() => this.background.delete(tracked));
    }
}

const EVENT_NAMES: Record<OutputEvent, string> = {
    recording_started: "recording-started",
    catchup: "catch-up",
    postmortem: "postmortem",
};

function targetTitle(name: OutputTargetName): string {
    return name === "slack" ? "Slack" : "Discord";
}
