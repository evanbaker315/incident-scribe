import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { CreateIncidentRequestSchema, type Capabilities } from "../../shared/api";
import { SeveritySchema } from "../../shared/domain";
import { createIncident } from "../data/client";
import { useMutation } from "../lib/useMutation";

const FIELD_LABELS: Record<string, string> = {
    title: "Title",
    meetingUrl: "Google Meet URL",
    service: "Service",
    severity: "Severity",
};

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
        <form className="new-incident" onSubmit={onSubmit} aria-labelledby="new-incident-heading">
            <h2 id="new-incident-heading">Send the scribe to a live call</h2>

            {capabilities && !liveEnabled && (
                <div className="notice notice-info">
                    <p>Live capture is off. {capabilities.live.reason}</p>
                    <p>You can still run the simulated incident above.</p>
                </div>
            )}

            <fieldset disabled={disabled}>
                <label className="field">
                    <span>Title</span>
                    <input
                        name="title"
                        required
                        maxLength={200}
                        placeholder="Checkout payments failing"
                    />
                </label>
                <label className="field">
                    <span>Google Meet URL</span>
                    <input
                        name="meetingUrl"
                        type="url"
                        required
                        placeholder="https://meet.google.com/abc-defg-hij"
                    />
                </label>
                <div className="field-row">
                    <label className="field">
                        <span>
                            Service <span className="muted">(optional)</span>
                        </span>
                        <input name="service" maxLength={100} placeholder="payments-api" />
                    </label>
                    <label className="field">
                        <span>
                            Severity <span className="muted">(optional)</span>
                        </span>
                        <select name="severity" defaultValue="">
                            <option value="">Not set</option>
                            {SeveritySchema.options.map((severity) => (
                                <option key={severity} value={severity}>
                                    {severity}
                                </option>
                            ))}
                        </select>
                    </label>
                </div>
                <label className="checkbox">
                    <input name="autoCatchup" type="checkbox" defaultChecked />
                    <span>Post a catch-up in the meeting chat when someone joins late</span>
                </label>
                <button type="submit" className="button">
                    {create.pending ? "Sending bot…" : "Create incident and send bot"}
                </button>
            </fieldset>

            {(validationError ?? create.error) && (
                <p className="form-error" role="alert">
                    {validationError ?? create.error}
                </p>
            )}
        </form>
    );
}
