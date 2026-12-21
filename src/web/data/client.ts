import { z } from "zod";
import {
    ApiErrorSchema,
    CapabilitiesSchema,
    IncidentSnapshotSchema,
    OutputDeliverySummarySchema,
    type Capabilities,
    type CreateIncidentRequest,
    type EditPostmortemRequest,
    type IncidentSnapshot,
    type OutputDeliverySummary,
    type StartReplayRequest,
    type UpdateIncidentRequest,
    EventTraceSchema,
    GlobalDiagnosticsSchema,
    IncidentDiagnosticsSchema,
    WebhookPayloadSchema,
    type EventTrace,
    type GlobalDiagnostics,
    type IncidentDiagnostics,
    type WebhookPayload,
} from "../../shared/api";
import {
    ChatMessageSchema,
    IncidentSchema,
    PostmortemSchema,
    type ChatMessage,
    type Incident,
    type Postmortem,
} from "../../shared/domain";

/**
 * This folder is deliberately not called "api": the Vite dev server proxies
 * every request path starting with /api to the local API, which would include
 * the dev server's own requests for src/web/api/*.ts modules.
 *
 * Typed helpers for every route in src/shared/api.ts. Responses are parsed
 * with the shared schemas so a server/dashboard mismatch fails loudly here
 * instead of as an undefined field deep inside a component.
 */

/** Carries the server's ApiError message so the UI can show it as-is. */
export class ApiRequestError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly code: string,
    ) {
        super(message);
        this.name = "ApiRequestError";
    }
}

/** A message safe to show to the user for anything a helper below can throw. */
export function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return "Something went wrong.";
}

async function request<T>(
    method: string,
    path: string,
    schema: z.ZodType<T> | null,
    body?: unknown,
    signal?: AbortSignal,
): Promise<T> {
    // The API accepts writes only as JSON (a guard against cross-site
    // requests, see src/server/http/api.ts), so every write sends a JSON
    // body, even an empty one.
    const write = method !== "GET";
    let response: Response;
    try {
        response = await fetch(path, {
            method,
            signal,
            headers: write ? { "Content-Type": "application/json" } : undefined,
            body: write ? JSON.stringify(body ?? {}) : undefined,
        });
    } catch (error) {
        if (signal?.aborted) throw error;
        throw new ApiRequestError(
            "Could not reach the Incident Scribe server. Is it running?",
            0,
            "network_error",
        );
    }

    if (!response.ok) {
        const parsed = ApiErrorSchema.safeParse(await response.json().catch(() => null));
        if (parsed.success) {
            throw new ApiRequestError(
                parsed.data.error.message,
                response.status,
                parsed.data.error.code,
            );
        }
        throw new ApiRequestError(
            `${method} ${path} failed with status ${response.status}.`,
            response.status,
            "http_error",
        );
    }

    if (schema === null) return undefined as T;

    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) {
        console.error(`Unexpected response from ${method} ${path}`, parsed.error);
        throw new ApiRequestError(
            `The server sent a response the dashboard does not understand (${method} ${path}).`,
            response.status,
            "invalid_response",
        );
    }
    return parsed.data;
}

function incidentPath(id: string): string {
    return `/api/incidents/${encodeURIComponent(id)}`;
}

export function streamUrl(id: string): string {
    return `${incidentPath(id)}/stream`;
}

export function getCapabilities(signal?: AbortSignal): Promise<Capabilities> {
    return request("GET", "/api/health", CapabilitiesSchema, undefined, signal);
}

export function listIncidents(signal?: AbortSignal): Promise<Incident[]> {
    return request("GET", "/api/incidents", z.array(IncidentSchema), undefined, signal);
}

export function createIncident(body: CreateIncidentRequest): Promise<Incident> {
    return request("POST", "/api/incidents", IncidentSchema, body);
}

export function startReplay(body: StartReplayRequest = {}): Promise<Incident> {
    return request("POST", "/api/replay", IncidentSchema, body);
}

export function getIncident(id: string, signal?: AbortSignal): Promise<IncidentSnapshot> {
    return request("GET", incidentPath(id), IncidentSnapshotSchema, undefined, signal);
}

export function updateIncident(id: string, body: UpdateIncidentRequest): Promise<Incident> {
    return request("PATCH", incidentPath(id), IncidentSchema, body);
}

export function stopCapture(id: string): Promise<Incident> {
    return request("POST", `${incidentPath(id)}/stop`, IncidentSchema);
}

export function sendCatchup(id: string): Promise<ChatMessage> {
    return request("POST", `${incidentPath(id)}/catchup`, ChatMessageSchema);
}

export function regeneratePostmortem(id: string): Promise<Postmortem> {
    return request("POST", `${incidentPath(id)}/postmortem`, PostmortemSchema);
}

/** Saves a person's edit. Fails with status 409 if `basedOnRevision` is no longer the latest. */
export function savePostmortemEdit(id: string, body: EditPostmortemRequest): Promise<Postmortem> {
    return request("PUT", `${incidentPath(id)}/postmortem`, PostmortemSchema, body);
}

/** Every revision, generated and edited, oldest first. */
export function listPostmortems(id: string, signal?: AbortSignal): Promise<Postmortem[]> {
    return request(
        "GET",
        `${incidentPath(id)}/postmortems`,
        z.array(PostmortemSchema),
        undefined,
        signal,
    );
}

export function deleteIncident(id: string): Promise<void> {
    return request("DELETE", incidentPath(id), null);
}

// Slack and Discord deliveries. Responses carry status only, never webhook URLs.

export function listOutputDeliveries(
    id: string,
    signal?: AbortSignal,
): Promise<OutputDeliverySummary[]> {
    return request(
        "GET",
        `${incidentPath(id)}/outputs`,
        z.array(OutputDeliverySummarySchema),
        undefined,
        signal,
    );
}

export function postPostmortemAgain(id: string): Promise<OutputDeliverySummary[]> {
    return request("POST", `${incidentPath(id)}/outputs/postmortem`, z.array(OutputDeliverySummarySchema));
}

export function resendDelivery(deliveryId: number): Promise<OutputDeliverySummary> {
    return request(
        "POST",
        `/api/output-deliveries/${encodeURIComponent(String(deliveryId))}/resend`,
        OutputDeliverySummarySchema,
    );
}

// Diagnostics (local developer tool; payloads come back redacted unless revealed)

export function getGlobalDiagnostics(signal?: AbortSignal): Promise<GlobalDiagnostics> {
    return request("GET", "/api/diagnostics", GlobalDiagnosticsSchema, undefined, signal);
}

export function getIncidentDiagnostics(
    id: string,
    signal?: AbortSignal,
): Promise<IncidentDiagnostics> {
    return request(
        "GET",
        `${incidentPath(id)}/diagnostics`,
        IncidentDiagnosticsSchema,
        undefined,
        signal,
    );
}

function webhookPath(webhookId: string): string {
    return `/api/webhook-events/${encodeURIComponent(webhookId)}`;
}

export function getEventTrace(webhookId: string, signal?: AbortSignal): Promise<EventTrace> {
    return request("GET", `${webhookPath(webhookId)}/trace`, EventTraceSchema, undefined, signal);
}

/** Redacted unless `reveal` is true, which returns this one event's raw body. */
export function getWebhookPayload(
    webhookId: string,
    reveal: boolean,
    signal?: AbortSignal,
): Promise<WebhookPayload> {
    const query = reveal ? "?reveal=1" : "";
    return request(
        "GET",
        `${webhookPath(webhookId)}/payload${query}`,
        WebhookPayloadSchema,
        undefined,
        signal,
    );
}

/** "Delete Recall media now": Recall deletes the recording media it stored for the bot. */
export function deleteRecallMedia(id: string): Promise<{ deletedAt: string }> {
    return request(
        "POST",
        `${incidentPath(id)}/recall-media/delete`,
        z.object({ deletedAt: z.string() }),
    );
}
