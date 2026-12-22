import type { ChatMessage } from "../../shared/domain";
import { isoNow } from "../lib/clock";
import type { WorkflowDeps } from "./ports";

/**
 * Longest message the scribe posts. Recall documents Google Meet's limit as
 * 4,000 characters; this stays well under it and keeps answers readable.
 */
export const MAX_CHAT_LENGTH = 1_500;

/**
 * Posts a reply to everyone in the meeting, then stores it and pushes it to
 * the dashboard. Used for @scribe answers and for plugins (`ctx.say`).
 *
 * Everyone sees it: Google Meet bots cannot message one person. A failed send
 * is stored as "failed" rather than thrown, so a caller never has to handle
 * it. Returns null if the incident was deleted while the send was in flight.
 */
export async function postToMeeting(
    deps: Pick<WorkflowDeps, "store" | "bus" | "runtimes">,
    incidentId: string,
    text: string,
): Promise<ChatMessage | null> {
    const { store, bus, runtimes } = deps;
    const runtime = runtimes.get(incidentId);
    const capped = text.length > MAX_CHAT_LENGTH ? `${text.slice(0, MAX_CHAT_LENGTH - 1)}…` : text;
    const createdAt = isoNow(runtime.scheduler);

    let status: ChatMessage["status"];
    let error: string | null = null;
    try {
        status = (await runtime.chat.sendToEveryone(capped)).status;
    } catch (failure) {
        status = "failed";
        error = failure instanceof Error ? failure.message : String(failure);
    }

    if (!store.getIncident(incidentId)) return null;
    const saved = store.addChatMessage({
        incidentId,
        direction: "outbound",
        kind: "answer",
        sender: null,
        recipients: "Everyone in the meeting",
        text: capped,
        status,
        error,
        createdAt,
    });
    bus.publish(incidentId, { type: "chat", message: saved });
    return saved;
}
