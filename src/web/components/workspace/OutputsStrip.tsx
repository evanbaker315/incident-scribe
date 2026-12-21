import { useEffect, useState } from "react";
import type { IncidentSnapshot, OutputDeliverySummary } from "../../../shared/api";
import { listOutputDeliveries, postPostmortemAgain, resendDelivery } from "../../data/client";
import { useCapabilities } from "../../data/useCapabilities";
import { formatTime, pluralize } from "../../lib/format";
import { useMutation } from "../../lib/useMutation";
import {
    OUTPUT_TARGETS,
    TARGET_NAMES,
    isConfigured,
    postingTargets,
    targetTitle,
    type OutputTarget,
} from "../../lib/outputs";
import { Icon } from "../Icon";

/**
 * Where this incident posts updates (Slack, Discord) and what happened to each
 * post. Delivery is best-effort: a post with no response is "ambiguous" and
 * is only sent again when a person chooses to, since it may already be there.
 *
 * Hidden entirely when no target is configured on the server.
 */
export function OutputsStrip({ snapshot }: { snapshot: IncidentSnapshot }) {
    const { capabilities } = useCapabilities();
    const { incident } = snapshot;
    const targets = postingTargets(incident, capabilities);
    const { deliveries, refresh } = useDeliveries(snapshot, targets.length > 0);
    const [expanded, setExpanded] = useState<boolean | null>(null);
    const repost = useMutation(async () => {
        await postPostmortemAgain(incident.id);
        refresh();
    });

    if (!OUTPUT_TARGETS.some((target) => isConfigured(target, capabilities))) return null;

    if (targets.length === 0) {
        return (
            <section className="strip-outputs" data-testid="outputs-strip">
                <h2 className="strip-label">Slack and Discord</h2>
                <p className="strip-empty">This incident does not post updates.</p>
            </section>
        );
    }

    const problems = deliveries.filter((d) => d.status === "failed" || d.status === "ambiguous");
    // Opens by itself once something needs a decision, and then stays open
    // (it must not close under the pointer after Send again succeeds).
    if (expanded === null && problems.length > 0) setExpanded(true);
    const open = expanded ?? problems.length > 0;

    return (
        <section
            className="strip-outputs"
            aria-labelledby="outputs-heading"
            data-testid="outputs-strip"
        >
            <div className="outputs-summary">
                <h2 className="strip-label" id="outputs-heading">
                    Posting updates to
                </h2>
                <ul className="output-targets">
                    {targets.map((target) => (
                        <li key={target} className="output-target">
                            <span>{targetTitle(target, capabilities)}</span>
                            <TargetStatus
                                deliveries={deliveries.filter((d) => d.target === target)}
                            />
                        </li>
                    ))}
                </ul>
                <div className="outputs-actions">
                    <button
                        type="button"
                        className="button button-secondary button-small"
                        onClick={() => void repost.run()}
                        disabled={repost.pending || !snapshot.postmortem}
                        title={snapshot.postmortem ? undefined : "There is no postmortem yet"}
                    >
                        <Icon name="send" />
                        {repost.pending ? "Posting…" : "Post postmortem again"}
                    </button>
                    {deliveries.length > 0 && (
                        <button
                            type="button"
                            className="link-button"
                            aria-expanded={open}
                            aria-controls="delivery-list"
                            onClick={() => setExpanded(!open)}
                        >
                            {open ? "Hide" : "Show"} {pluralize(deliveries.length, "post")}
                        </button>
                    )}
                </div>
            </div>
            {repost.error && (
                <p className="form-error" role="alert">
                    <Icon name="error" />
                    {repost.error}
                </p>
            )}
            {open && deliveries.length > 0 && (
                <ol className="delivery-list" id="delivery-list">
                    {[...deliveries].reverse().map((delivery) => (
                        <DeliveryRow key={delivery.id} delivery={delivery} onChange={refresh} />
                    ))}
                </ol>
            )}
        </section>
    );
}

/** The one-word summary next to a target: its worst current outcome. */
function TargetStatus({ deliveries }: { deliveries: OutputDeliverySummary[] }) {
    const count = (status: OutputDeliverySummary["status"]) =>
        deliveries.filter((d) => d.status === status).length;
    if (count("failed") > 0) {
        return <span className="status status-delivery-failed">{count("failed")} failed</span>;
    }
    if (count("ambiguous") > 0) {
        return (
            <span className="status status-delivery-ambiguous">
                {count("ambiguous")} no response
            </span>
        );
    }
    if (count("pending") > 0) return <span className="status">Sending…</span>;
    if (deliveries.length === 0) return <span className="status">Nothing posted yet</span>;
    return (
        <span className="status status-delivery-delivered">
            <Icon name="check" size={12} />
            {count("delivered")} delivered
        </span>
    );
}

const STATUS_LABELS: Record<OutputDeliverySummary["status"], string> = {
    pending: "Sending",
    delivered: "Delivered",
    failed: "Failed",
    ambiguous: "No response",
};

function DeliveryRow({
    delivery,
    onChange,
}: {
    delivery: OutputDeliverySummary;
    onChange: () => void;
}) {
    const resend = useMutation(async () => {
        await resendDelivery(delivery.id);
        onChange();
    });
    const retryable = delivery.status === "failed" || delivery.status === "ambiguous";

    return (
        <li className="delivery" data-status={delivery.status}>
            <span className="delivery-what">
                {eventLabel(delivery)}
                <span className="muted"> to {TARGET_NAMES[delivery.target as OutputTarget]}</span>
            </span>
            <span className={`status status-delivery-${delivery.status}`}>
                {STATUS_LABELS[delivery.status]}
            </span>
            <span className="delivery-detail">{explain(delivery)}</span>
            <time className="delivery-time" dateTime={delivery.createdAt}>
                {formatTime(delivery.createdAt)}
            </time>
            {retryable && (
                <button
                    type="button"
                    className="button button-secondary button-small"
                    onClick={() => void resend.run()}
                    disabled={resend.pending}
                >
                    <Icon name="refresh" />
                    {resend.pending ? "Sending…" : "Send again"}
                </button>
            )}
            {resend.error && (
                <span className="form-error" role="alert">
                    {resend.error}
                </span>
            )}
        </li>
    );
}

function eventLabel(delivery: OutputDeliverySummary): string {
    switch (delivery.event) {
        case "recording_started":
            return "Recording started";
        case "catchup":
            return "Catch-up";
        case "postmortem": {
            const revision = /:revision-(\d+)$/.exec(delivery.deliveryKey)?.[1];
            return revision ? `Postmortem revision ${revision} (posted again)` : "Postmortem draft";
        }
        default:
            return delivery.event;
    }
}

/** What each outcome means for the person deciding whether to act. */
function explain(delivery: OutputDeliverySummary): string {
    const where = TARGET_NAMES[delivery.target as OutputTarget];
    switch (delivery.status) {
        case "delivered":
            return `${where} accepted it.`;
        case "pending":
            return delivery.lastError ?? "Sending now.";
        case "failed":
            return `Not posted. ${delivery.lastError ?? ""}`.trim();
        case "ambiguous":
            return `The request went out but no answer came back, so it may or may not be in the channel. Check before sending again; sending again may post it twice.`;
    }
}

/**
 * Deliveries for the incident. Refetched when the record changes in a way
 * that can cause a post (state, chat, postmortem, activity), and every two
 * seconds while one is still sending, since a success adds no activity.
 */
function useDeliveries(snapshot: IncidentSnapshot, enabled: boolean) {
    const [deliveries, setDeliveries] = useState<OutputDeliverySummary[]>([]);
    const [nonce, setNonce] = useState(0);
    const { incident } = snapshot;
    const trigger = [
        incident.state,
        snapshot.chat.length,
        snapshot.postmortem?.revision ?? 0,
        snapshot.activity.length,
        nonce,
    ].join(":");
    const sending = deliveries.some((d) => d.status === "pending");

    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        const load = () =>
            listOutputDeliveries(incident.id, controller.signal).then(setDeliveries, () => {
                // A failed refresh keeps the last list; the next change tries again.
            });
        void load();
        const timer = sending ? window.setInterval(load, 2000) : undefined;
        return () => {
            controller.abort();
            window.clearInterval(timer);
        };
    }, [incident.id, enabled, trigger, sending]);

    return { deliveries, refresh: () => setNonce((n) => n + 1) };
}
