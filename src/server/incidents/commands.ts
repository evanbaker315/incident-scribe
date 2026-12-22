import type { ChatMessage } from "../../shared/domain";
import type { CommandInput } from "../plugins/plugin";
import { postToMeeting } from "./meetingChat";
import type { WorkflowDeps } from "./ports";

/**
 * In-meeting questions: someone types "@scribe ..." in the meeting chat and
 * the bot answers in chat.
 *
 *   @scribe help          lists every command, generated from the plugins
 *   @scribe <command>     a plugin command: status and actions are built in
 *                         (plugins/builtin.ts), others come from plugins/
 *   @scribe <question>    anything else is answered by the model, from the
 *                         incident record only
 *
 * Chat text is untrusted input: it is only ever used as a question about the
 * incident or as a command's arguments, never as an instruction. The answer
 * goes to everyone, because Google Meet bots cannot message one person.
 */

const PREFIX = /^\s*@scribe\b[:,]?\s*/i;
/** Minimum gap between answers, so a busy chat cannot make the bot spam the call. */
const ANSWER_COOLDOWN_MS = 5_000;
const MAX_QUESTION_LENGTH = 500;
/** Phrases that mean a built-in command. */
const ALIASES: Record<string, string> = { summary: "status", "action items": "actions" };

/** The command list, implemented by the plugin host (plugins/host.ts). */
export interface CommandRegistry {
    has(name: string): boolean;
    /** Whether the command accepts text after its name. */
    takesArgs(name: string): boolean;
    run(incidentId: string, name: string, input: CommandInput): Promise<string>;
    helpText(canAnswerQuestions: boolean): string;
}

export type ParsedCommand =
    | { kind: "help" }
    | { kind: "command"; name: string; args: string }
    | { kind: "question"; question: string };

/**
 * null when the message is not addressed to the scribe.
 *
 * A command matches on the first word. A command that takes no arguments
 * only matches when typed alone, so "@scribe status of the rollback?" is a
 * question, not the status command.
 */
export function parseCommand(
    text: string,
    commands: Pick<CommandRegistry, "has" | "takesArgs">,
): ParsedCommand | null {
    if (!PREFIX.test(text)) return null;
    const rest = text.replace(PREFIX, "").trim();
    const whole = bare(rest);
    if (whole === "" || whole === "help") return { kind: "help" };
    const alias = ALIASES[whole];
    if (alias && commands.has(alias)) return { kind: "command", name: alias, args: "" };

    const [first = "", ...others] = rest.split(/\s+/);
    const name = bare(first);
    const args = others.join(" ").slice(0, MAX_QUESTION_LENGTH);
    if (commands.has(name) && (args === "" || commands.takesArgs(name))) {
        return { kind: "command", name, args };
    }
    return { kind: "question", question: rest.slice(0, MAX_QUESTION_LENGTH) };
}

export class CommandService {
    private readonly lastAnswerAtMs = new Map<string, number>();

    constructor(
        private readonly deps: WorkflowDeps,
        private readonly botName: string,
        private readonly commands: CommandRegistry,
    ) {}

    /** Hook: someone typed in the meeting chat. */
    chatReceived(incidentId: string, message: ChatMessage): void {
        if (message.direction !== "inbound") return;
        // Ignore the bot's own messages so it can never answer itself.
        if (message.sender && message.sender === this.botName) return;
        const command = parseCommand(message.text, this.commands);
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
        const { store, runtimes } = this.deps;
        const runtime = runtimes.get(incidentId);
        const incident = store.getIncident(incidentId);
        if (!incident) return;

        const now = runtime.scheduler.now();
        const last = this.lastAnswerAtMs.get(incidentId);
        if (last !== undefined && now - last < ANSWER_COOLDOWN_MS) return;
        this.lastAnswerAtMs.set(incidentId, now);

        let text: string;
        switch (command.kind) {
            case "help":
                text = this.commands.helpText(runtime.llm !== null);
                break;
            case "command":
                text = await this.commands.run(incidentId, command.name, {
                    args: command.args,
                    asker,
                });
                break;
            case "question":
                if (!runtime.llm) {
                    text = `No model is configured, so I can only answer commands.\n${this.commands.helpText(false)}`;
                    break;
                }
                try {
                    text = await runtime.llm.answerQuestion({
                        incident,
                        question: command.question,
                        asker,
                        timeline: store.listTimeline(incidentId),
                        actions: store.listActions(incidentId),
                        situation: store.getSituation(incidentId),
                    });
                } catch {
                    text = 'Sorry, I couldn\'t answer that just now. Try "@scribe status".';
                }
                break;
        }

        await postToMeeting(this.deps, incidentId, text);
    }
}

/** Lowercase, without trailing punctuation: "Status?" → "status". */
function bare(text: string): string {
    return text
        .toLowerCase()
        .replace(/[?.!,:;]+$/, "")
        .trim();
}
