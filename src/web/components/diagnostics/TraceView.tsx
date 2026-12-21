import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import type { EventTrace, WebhookEventSummary, WebhookPayload } from "../../../shared/api";
import { errorMessage, getEventTrace, getWebhookPayload } from "../../data/client";
import { formatTime, pluralize } from "../../lib/format";
import { Icon, type IconName } from "../Icon";

/**
 * The headline of the diagnostics page: pick a webhook, see its journey
 * through the code, one step per line, the same order as "Follow one event
 * through the code" in the README.
 *
 * Everything here is redacted by the server. The raw payload can be revealed
 * for the selected event only, after a warning; choosing another event hides
 * it again.
 */

type Filter = "all" | "transcript" | "other" | "problems";

const FILTERS: { id: Filter; label: string }[] = [
    { id: "all", label: "All" },
    { id: "transcript", label: "Transcript" },
    { id: "other", label: "Other" },
    { id: "problems", label: "Problems" },
];

function matches(event: WebhookEventSummary, filter: Filter): boolean {
    switch (filter) {
        case "all":
            return true;
        case "transcript":
            return event.event === "transcript.data";
        case "other":
            return event.event !== "transcript.data";
        case "problems":
            return event.status === "unmatched" || event.status === "failed";
    }
}

export function TraceView({
    webhooks,
    version,
    emptyMessage,
    showIncident = false,
}: {
    /** Oldest first. The list shows newest first. */
    webhooks: WebhookEventSummary[];
    /** Changes when the page refreshes, so the open trace refreshes too. */
    version: number;
    emptyMessage: string;
    showIncident?: boolean;
}) {
    const [filter, setFilter] = useState<Filter>("all");
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const newestFirst = useMemo(
        () => [...webhooks].sort((a, b) => b.arrival - a.arrival),
        [webhooks],
    );
    const shown = newestFirst.filter((event) => matches(event, filter));
    // Default to the newest transcript line: that is the trace with the most steps.
    const selected =
        webhooks.find((event) => event.webhookId === selectedId) ??
        newestFirst.find((event) => event.event === "transcript.data") ??
        newestFirst[0] ??
        null;

    return (
        <section className="card diag-card trace-card" aria-labelledby="trace-heading">
            <div className="diag-card-heading">
                <h2 id="trace-heading">Event trace</h2>
                <span className="panel-count">{pluralize(webhooks.length, "webhook")}</span>
                <span className="status status-redacted diag-card-action">
                    <Icon name="eyeOff" size={14} />
                    Redacted for screen sharing
                </span>
            </div>

            {webhooks.length === 0 ? (
                <p className="empty diag-empty" data-testid="trace-empty">
                    {emptyMessage}
                </p>
            ) : (
                <div className="trace-layout">
                    <div className="trace-events">
                        <div
                            className="segmented trace-filter"
                            role="group"
                            aria-label="Show events"
                        >
                            {FILTERS.map(({ id, label }) => (
                                <button
                                    key={id}
                                    type="button"
                                    className="segment"
                                    aria-pressed={filter === id}
                                    onClick={() => setFilter(id)}
                                >
                                    <span>{label}</span>
                                </button>
                            ))}
                        </div>
                        {shown.length === 0 ? (
                            <p className="empty">No events match this filter.</p>
                        ) : (
                            <ol className="event-list" aria-label="Webhooks, newest first">
                                {shown.map((event) => (
                                    <li key={event.webhookId}>
                                        <button
                                            type="button"
                                            className="event-row"
                                            aria-pressed={event.webhookId === selected?.webhookId}
                                            onClick={() => setSelectedId(event.webhookId)}
                                        >
                                            <span
                                                className={`event-status status-dot-${event.status}`}
                                                title={event.status}
                                                aria-hidden="true"
                                            />
                                            <span className="event-name mono">{event.event}</span>
                                            <time dateTime={event.receivedAt}>
                                                {formatTime(event.receivedAt)}
                                            </time>
                                            <span className="event-id mono">
                                                {shortId(event.webhookId)}
                                                {event.status !== "processed" && (
                                                    <span className="sr-only">
                                                        , {event.status}
                                                    </span>
                                                )}
                                            </span>
                                        </button>
                                    </li>
                                ))}
                            </ol>
                        )}
                    </div>
                    {selected && (
                        <TraceDetail
                            key={selected.webhookId}
                            event={selected}
                            version={version}
                            showIncident={showIncident}
                        />
                    )}
                </div>
            )}
        </section>
    );
}

function TraceDetail({
    event,
    version,
    showIncident,
}: {
    event: WebhookEventSummary;
    version: number;
    showIncident: boolean;
}) {
    const [trace, setTrace] = useState<EventTrace | null>(null);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        const controller = new AbortController();
        getEventTrace(event.webhookId, controller.signal)
            .then((value) => {
                setTrace(value);
                setError(null);
            })
            .catch((reason: unknown) => {
                if (!controller.signal.aborted) setError(errorMessage(reason));
            });
        return () => controller.abort();
    }, [event.webhookId, version]);

    return (
        <div className="trace-detail" data-testid="trace-detail">
            <header className="trace-head">
                <h3 className="mono">{event.event}</h3>
                <span className="mono muted" title={event.webhookId}>
                    {shortId(event.webhookId)}
                </span>
                <time dateTime={event.receivedAt}>{formatTime(event.receivedAt)}</time>
                {showIncident && event.incidentId && (
                    <Link to={`/incidents/${encodeURIComponent(event.incidentId)}/diagnostics`}>
                        Open incident
                    </Link>
                )}
            </header>

            {error && <p className="form-error">{error}</p>}
            {trace ? (
                <ol className="trace-steps" aria-label="Processing steps">
                    {trace.steps.map((step, index) => (
                        <li key={index} className={`trace-step ${stepClass(step.ok)}`}>
                            <span className="trace-mark">
                                <Icon name={stepIcon(step.ok)} size={14} />
                                <span className="sr-only">{stepWord(step.ok)}: </span>
                            </span>
                            <span className="trace-label">{step.label}</span>
                            {step.detail && (
                                <span className="trace-detail-text">{step.detail}</span>
                            )}
                        </li>
                    ))}
                </ol>
            ) : (
                !error && <p className="muted">Loading trace…</p>
            )}

            <PayloadView webhookId={event.webhookId} expired={event.payloadExpired} />
        </div>
    );
}

type PayloadState =
    | { mode: "closed" }
    | { mode: "confirm" }
    | { mode: "loading"; reveal: boolean }
    | { mode: "open"; payload: WebhookPayload };

/** Redacted on request; raw only after the warning, for this event only. */
function PayloadView({ webhookId, expired }: { webhookId: string; expired: boolean }) {
    const [state, setState] = useState<PayloadState>({ mode: "closed" });
    const [error, setError] = useState<string | null>(null);

    if (expired) {
        return (
            <p className="empty payload-expired" data-testid="payload-expired">
                Payload expired. Webhook bodies are deleted after the retention period; the trace
                above comes from the records the event left behind.
            </p>
        );
    }

    async function load(reveal: boolean) {
        setState({ mode: "loading", reveal });
        setError(null);
        try {
            setState({ mode: "open", payload: await getWebhookPayload(webhookId, reveal) });
        } catch (reason) {
            setError(errorMessage(reason));
            setState({ mode: "closed" });
        }
    }

    const open = state.mode === "open" ? state.payload : null;
    const raw = open !== null && !open.redacted;

    return (
        <div className="payload">
            <div className="payload-actions">
                {open === null || raw ? (
                    <button
                        type="button"
                        className="button button-secondary button-small"
                        onClick={() => void load(false)}
                        disabled={state.mode === "loading"}
                    >
                        <Icon name="file" />
                        {raw ? "Hide raw, show redacted" : "Show payload (redacted)"}
                    </button>
                ) : (
                    <button
                        type="button"
                        className="button button-quiet button-small"
                        onClick={() => setState({ mode: "closed" })}
                    >
                        Hide payload
                    </button>
                )}
                {!raw && state.mode !== "confirm" && (
                    <button
                        type="button"
                        className="button button-quiet button-small"
                        onClick={() => setState({ mode: "confirm" })}
                        disabled={state.mode === "loading"}
                    >
                        <Icon name="eye" />
                        Reveal raw payload
                    </button>
                )}
            </div>

            {state.mode === "confirm" && (
                <div
                    className="alert alert-warn reveal-warning"
                    role="alertdialog"
                    aria-label="Reveal raw payload"
                >
                    <Icon name="alert" />
                    <div>
                        <p>
                            <strong>The raw payload is not redacted.</strong> It can include
                            participant names, what people said, and meeting links. It is shown for
                            this one event only. Reveal it only if nobody else can see your screen.
                        </p>
                        <div className="reveal-buttons">
                            <button
                                type="button"
                                className="button button-danger button-small"
                                onClick={() => void load(true)}
                            >
                                Reveal this payload
                            </button>
                            <button
                                type="button"
                                className="button button-secondary button-small"
                                onClick={() => setState({ mode: "closed" })}
                            >
                                Cancel
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {error && <p className="form-error">{error}</p>}

            {open && (
                <figure className={`payload-body ${raw ? "is-raw" : ""}`}>
                    <figcaption>
                        {raw ? (
                            <span className="status status-level-error">Raw: not redacted</span>
                        ) : (
                            <span className="status status-redacted">Redacted</span>
                        )}
                    </figcaption>
                    {open.expired ? (
                        <p className="empty">Payload expired.</p>
                    ) : (
                        <pre className="code-block" tabIndex={0}>
                            {JSON.stringify(open.body, null, 2)}
                        </pre>
                    )}
                </figure>
            )}
        </div>
    );
}

function stepClass(ok: boolean | null): string {
    return ok === true ? "is-ok" : ok === false ? "is-failed" : "is-skipped";
}

function stepIcon(ok: boolean | null): IconName {
    return ok === true ? "check" : ok === false ? "error" : "minus";
}

function stepWord(ok: boolean | null): string {
    return ok === true ? "Done" : ok === false ? "Failed" : "Not applicable";
}

/** "msg_3NnTa1b2c3d4e5f6" -> "msg_…d4e5f6". IDs share a prefix, so keep the end. */
function shortId(id: string): string {
    const prefix = /^[a-z]+_/.exec(id)?.[0] ?? "";
    return id.length > prefix.length + 10 ? `${prefix}…${id.slice(-6)}` : id;
}
