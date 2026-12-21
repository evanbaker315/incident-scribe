import type { ChatMessage } from "../../shared/domain";
import { isoNow } from "../lib/clock";
import { renderCatchupMessage } from "./catchup";
import type { WorkflowDeps } from "./ports";

/**
 * In-meeting questions: someone types "@scribe status" in the meeting chat and
 * the bot answers in chat.
 *
 *   @scribe status        current situation, rendered from the record
 *   @scribe actions       open action items and owners
 *   @scribe help          what the bot understands
 *   @scribe <question>    answered by the model from the incident record only
 *
 * Chat text is untrusted input: it is only ever used as a question about the
 * incident, never as an instruction. The answer goes to everyone, because
 * Google Meet bots cannot message one person.
 */

const PREFIX = /^\s*@scribe\b[:,]?\s*/i;
const MAX_ANSWER_LENGTH = 1_500;
/** Minimum gap between answers, so a busy chat cannot make the bot spam the call. */
const ANSWER_COOLDOWN_MS = 5_000;

export type ParsedCommand =
    | { kind: "status" }
    | { kind: "actions" }
    | { kind: "help" }
    | { kind: "question"; question: string };

/** null when the message is not addressed to the scribe. */
export function parseCommand(text: string): ParsedCommand | null {
    if (!PREFIX.test(text)) return null;
    const rest = text.replace(PREFIX, "").trim();
    const word = rest.toLowerCase().replace(/[?.!]+$/, "");
    if (word === "" || word === "help") return { kind: "help" };
    if (word === "status" || word === "summary") return { kind: "status" };
    if (word === "actions" || word === "action items") return { kind: "actions" };
    return { kind: "question", question: rest.slice(0, 500) };
}

export class CommandService {
    private readonly lastAnswerAtMs = new Map<string, number>();

    constructor(
        private readonly deps: WorkflowDeps,
        private readonly botName: string,
    ) {}

    /** Hook: someone typed in the meeting chat. */
    chatReceived(incidentId: string, message: ChatMessage): void {
        if (message.direction !== "inbound") return;
        // Ignore the bot's own messages so it can never answer itself.
        if (message.sender && message.sender === this.botName) return;
        const command = parseCommand(message.text);
        if (!command) return;
        // Hooks must return at once, so the answer runs unawaited; log a
        // failure rather than let it crash the process.
        this.answer(incidentId, command, message.sender ?? "someone").catch((error: unknown) => {
            console.error("[commands] answer failed", error);
        });
    }

    /** Forgets everything held for an incident that is finished or deleted. */
    dispose(incidentId: string): void {
        this.lastAnswerAtMs.delete(incidentId);
    }

    private async answer(incidentId: string, command: ParsedCommand, asker: string): Promise<void> {
        const { store, bus, runtimes } = this.deps;
        const runtime = runtimes.get(incidentId);
        const incident = store.getIncident(incidentId);
        if (!incident) return;

        const now = runtime.scheduler.now();
        const last = this.lastAnswerAtMs.get(incidentId);
        if (last !== undefined && now - last < ANSWER_COOLDOWN_MS) return;
        this.lastAnswerAtMs.set(incidentId, now);

        const situation = store.getSituation(incidentId);
        const timeline = store.listTimeline(incidentId);
        const actions = store.listActions(incidentId);
        let text: string;

        switch (command.kind) {
            case "help":
                text =
                    'Incident Scribe commands: "@scribe status" for the current situation, "@scribe actions" for open action items, or "@scribe" followed by a question about this incident.';
                break;
            case "status":
                text = renderCatchupMessage({ names: [], situation, timeline, actions }).replace(
                    /^Incident Scribe catch-up \(visible to everyone\)\. Catch-up for anyone who just joined\./,
                    `Incident Scribe status for ${asker} (visible to everyone).`,
                );
                break;
            case "actions": {
                const open = actions.filter((action) => action.status !== "done");
                text = open.length
                    ? [
                          "Open actions:",
                          ...open.map((a) => `- ${a.description} (${a.owner ?? "unassigned"})`),
                      ].join("\n")
                    : "No open action items have been recorded yet.";
                break;
            }
            case "question":
                if (!runtime.llm) {
                    text =
                        'I can only answer "@scribe status" and "@scribe actions" right now: no model is configured.';
                    break;
                }
                try {
                    text = await runtime.llm.answerQuestion({
                        incident,
                        question: command.question,
                        asker,
                        timeline,
                        actions,
                        situation,
                    });
                } catch {
                    text = 'Sorry, I couldn\'t answer that just now. Try "@scribe status".';
                }
                break;
        }

        text = text.length > MAX_ANSWER_LENGTH ? `${text.slice(0, MAX_ANSWER_LENGTH - 1)}…` : text;
        const createdAt = isoNow(runtime.scheduler);
        let status: ChatMessage["status"];
        let error: string | null = null;
        try {
            status = (await runtime.chat.sendToEveryone(text)).status;
        } catch (failure) {
            status = "failed";
            error = failure instanceof Error ? failure.message : String(failure);
        }
        // The model call and the send take time; the incident may be gone by now.
        if (!store.getIncident(incidentId)) return;
        const saved = store.addChatMessage({
            incidentId,
            direction: "outbound",
            kind: "answer",
            sender: null,
            recipients: "Everyone in the meeting",
            text,
            status,
            error,
            createdAt,
        });
        bus.publish(incidentId, { type: "chat", message: saved });
    }
}
