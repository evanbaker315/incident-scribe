import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { CreateIncidentRequestSchema, type Capabilities } from "../../shared/api";
import { SeveritySchema } from "../../shared/domain";
import { createIncident } from "../data/client";
import { useMutation } from "../lib/useMutation";
import { Icon } from "./Icon";
import { OutputOptions } from "./OutputOptions";
import { ZeroDataRetentionField } from "./ZeroDataRetention";

const FIELD_LABELS: Record<string, string> = {
    title: "Title",
    meetingUrl: "Google Meet URL",
    service: "Service",
    severity: "Severity",
};

/** Severity is optional, so "Not set" is a real choice the reader can return to. */
const SEVERITY_CHOICES = [
    { value: "", label: "Not set" },
    ...SeveritySchema.options.map((severity) => ({ value: severity, label: severity })),
];

export function NewIncidentForm({ capabilities }: { capabilities: Capabilities | null }) {
    const navigate = useNavigate();
    const create = useMutation(createIncident);
    const [validationError, setValidationError] = useState<string | null>(null);

    // Until /api/health answers we do not know whether live mode works, so the
    // form stays disabled rather than inviting a request that may fail.
    const liveEnabled = capabilities?.live.enabled ?? false;
    const disabled = !liveEnabled || create.pending;

    async function onSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const severity = String(form.get("severity") ?? "");

        // The same schema the server uses, so the user sees a precise message
        // before a bot is requested instead of a generic 400.
        const parsed = CreateIncidentRequestSchema.safeParse({
            title: form.get("title"),
            meetingUrl: form.get("meetingUrl"),
            service: String(form.get("service") ?? "").trim() || null,
            severity: severity === "" ? null : severity,
            autoCatchup: form.get("autoCatchup") === "on",
            postToSlack: form.get("postToSlack") === "on",
            postToDiscord: form.get("postToDiscord") === "on",
            zeroDataRetention: form.get("zeroDataRetention") === "on",
        });
        if (!parsed.success) {
            const issue = parsed.error.issues[0];
            const field = FIELD_LABELS[String(issue?.path[0])] ?? "Input";
            setValidationError(`${field}: ${issue?.message ?? "invalid value"}`);
            return;
        }
        setValidationError(null);

        const incident = await create.run(parsed.data);
        if (incident) await navigate(`/incidents/${incident.id}`);
    }

    return (
        <form
            className="card start-card new-incident"
            onSubmit={onSubmit}
            aria-labelledby="new-incident-heading"
        >
            <div className="start-card-heading">
                <h2 id="new-incident-heading">Send the scribe to a live call</h2>
                <p className="muted">
                    Creates the incident and sends a bot to your Google Meet. The record builds as
                    people talk.
                </p>
            </div>

            {capabilities && !liveEnabled && (
                <div className="alert alert-info">
                    <Icon name="info" />
                    <div>
                        <p>Live capture is off. {capabilities.live.reason}</p>
                        <p>You can still run the simulated incident.</p>
                    </div>
                </div>
            )}

            <fieldset disabled={disabled}>
                <label className="field">
                    <span className="field-label">Title</span>
                    <input
                        name="title"
                        required
                        maxLength={200}
                        placeholder="Checkout payments failing"
                    />
                </label>
                <label className="field">
                    <span className="field-label">Google Meet URL</span>
                    <input
                        name="meetingUrl"
                        type="url"
                        required
                        placeholder="https://meet.google.com/abc-defg-hij"
                    />
                </label>
                <label className="field">
                    <span className="field-label">
                        Service <span className="optional">(optional)</span>
                    </span>
                    <input name="service" maxLength={100} placeholder="payments-api" />
                </label>
                <fieldset className="field segmented-field">
                    <legend className="field-label">
                        Severity <span className="optional">(optional)</span>
                    </legend>
                    <div className="segmented" data-testid="severity-control">
                        {SEVERITY_CHOICES.map((choice) => (
                            <label key={choice.value || "none"} className="segment">
                                <input
                                    type="radio"
                                    name="severity"
                                    value={choice.value}
                                    defaultChecked={choice.value === ""}
                                />
                                <span>{choice.label}</span>
                            </label>
                        ))}
                    </div>
                </fieldset>
                <label className="switch">
                    <input name="autoCatchup" type="checkbox" role="switch" defaultChecked />
                    <span className="switch-track" aria-hidden="true" />
                    <span>Post a catch-up in the meeting chat when someone joins late</span>
                </label>
                <OutputOptions capabilities={capabilities} />
                <ZeroDataRetentionField />
                <div className="form-actions">
                    <button type="submit" className="button button-secondary">
                        <Icon name="send" />
                        {create.pending ? "Sending bot…" : "Create incident and send bot"}
                    </button>
                </div>
            </fieldset>

            {(validationError ?? create.error) && (
                <p className="form-error" role="alert">
                    <Icon name="error" />
                    {validationError ?? create.error}
                </p>
            )}
        </form>
    );
}
