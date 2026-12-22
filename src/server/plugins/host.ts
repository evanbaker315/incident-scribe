import type {
    ActionItem,
    ChatMessage,
    Incident,
    Participant,
    Postmortem,
    RootCause,
    TimelineEntry,
    Utterance,
} from "../../shared/domain";
import type { CommandRegistry } from "../incidents/commands";
import type { HookListener } from "../incidents/hooks";
import { postToMeeting } from "../incidents/meetingChat";
import type { RecordUpdate, WorkflowDeps } from "../incidents/ports";
import { RealScheduler, type Scheduler } from "../lib/clock";
import type {
    ActionChange,
    CommandInput,
    Plugin,
    PluginContext,
    PluginEvents,
    RootCauseChange,
} from "./plugin";

/** How long a plugin command may take before the meeting gets an error reply. */
export const COMMAND_TIMEOUT_MS = 10_000;

/** "help" is generated from the registry, so no plugin may define it. */
const RESERVED_COMMANDS = new Set(["help"]);
const COMMAND_NAME = /^[a-z][a-z0-9-]*$/;

export interface PluginHostOptions {
    /** Where `ctx.log` and plugin failures go. Defaults to the console. */
    log?: (line: string) => void;
    commandTimeoutMs?: number;
    /**
     * Times the command timeout. Real time by default, not the incident's
     * clock: the timeout limits how long outside code may run, and a
     * simulated incident's virtual clock may run fast or not at all.
     */
    timeoutScheduler?: Scheduler;
}

/**
 * Runs the plugins listed in plugins/index.ts.
 *
 * It is one more workflow listener (like the analyzer or catch-up): ingest
 * and the analyzer notify it through the hook hub, and it calls each
 * plugin's handlers with a small context. It also turns the analyzer's
 * record updates into the events plugins care about: an action recorded or
 * changed, a new timeline entry, the root cause moving.
 *
 * It owns the "@scribe" command registry: the meeting-chat side
 * (incidents/commands.ts) asks it whether a word is a command and to run it.
 */
export class PluginHost implements HookListener, CommandRegistry {
    private readonly commands = new Map<string, { plugin: Plugin; help: string; args?: string }>();
    private readonly log: (line: string) => void;
    private readonly timeoutMs: number;
    private readonly timeoutScheduler: Scheduler;

    constructor(
        private readonly deps: Pick<WorkflowDeps, "store" | "bus" | "runtimes">,
        private readonly plugins: readonly Plugin[],
        options: PluginHostOptions = {},
    ) {
        this.log = options.log ?? ((line) => console.log(line));
        this.timeoutMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
        this.timeoutScheduler = options.timeoutScheduler ?? new RealScheduler();
        this.register();
    }

    // ---- Commands (CommandRegistry) -------------------------------------

    has(name: string): boolean {
        return this.commands.has(name);
    }

    takesArgs(name: string): boolean {
        return this.commands.get(name)?.args !== undefined;
    }

    helpText(canAnswerQuestions: boolean): string {
        const lines = ["Incident Scribe commands:"];
        for (const [name, command] of this.commands) {
            const usage = command.args ? `@scribe ${name} ${command.args}` : `@scribe ${name}`;
            lines.push(`- "${usage}": ${command.help}`);
        }
        if (canAnswerQuestions) {
            lines.push('Or "@scribe" followed by a question about this incident.');
        }
        return lines.join("\n");
    }

    async run(incidentId: string, name: string, request: CommandInput): Promise<string> {
        const command = this.commands.get(name);
        const incident = this.deps.store.getIncident(incidentId);
        if (!command || !incident) return 'Unknown command. Try "@scribe help".';
        if (incident.mode === "replay" && !command.plugin.runInReplay) {
            return `"@scribe ${name}" isn't available in the simulation.`;
        }
        const run = command.plugin.commands?.[name]?.run;
        if (!run) return 'Unknown command. Try "@scribe help".';

        const scheduler = this.timeoutScheduler;
        let timer: ReturnType<typeof scheduler.setTimer> | null = null;
        const timeout = new Promise<never>((_, reject) => {
            timer = scheduler.setTimer(this.timeoutMs, () =>
                reject(new Error(`timed out after ${this.timeoutMs / 1000}s`)),
            );
        });
        try {
            const reply = await Promise.race([
                Promise.resolve().then(() => run(this.context(command.plugin, incident), request)),
                timeout,
            ]);
            if (typeof reply !== "string" || reply.trim() === "") {
                throw new Error("the command returned no text");
            }
            return reply;
        } catch (error) {
            this.failed(command.plugin, `command "${name}"`, error);
            return `Sorry, "@scribe ${name}" failed. Try "@scribe status".`;
        } finally {
            if (timer) scheduler.clearTimer(timer);
        }
    }

    // ---- Events (HookListener) -------------------------------------------

    utteranceAdded(incidentId: string, utterance: Utterance): void {
        this.dispatch(incidentId, "utteranceAdded", (on, ctx) =>
            on.utteranceAdded?.(ctx, utterance),
        );
    }

    participantJoined(incidentId: string, participant: Participant): void {
        this.dispatch(incidentId, "participantJoined", (on, ctx) =>
            on.participantJoined?.(ctx, participant),
        );
    }

    participantLeft(incidentId: string, participant: Participant): void {
        this.dispatch(incidentId, "participantLeft", (on, ctx) =>
            on.participantLeft?.(ctx, participant),
        );
    }

    chatReceived(incidentId: string, message: ChatMessage): void {
        this.dispatch(incidentId, "chatReceived", (on, ctx) => on.chatReceived?.(ctx, message));
    }

    stateChanged(incidentId: string, incident: Incident): void {
        this.dispatch(incidentId, "stateChanged", (on, ctx) => on.stateChanged?.(ctx, incident));
    }

    postmortemSaved(incidentId: string, postmortem: Postmortem): void {
        this.dispatch(incidentId, "postmortemSaved", (on, ctx) =>
            on.postmortemSaved?.(ctx, postmortem),
        );
    }

    recordUpdated(incidentId: string, update: RecordUpdate): void {
        for (const change of actionChanges(update)) {
            this.dispatch(incidentId, "actionChanged", (on, ctx) =>
                on.actionChanged?.(ctx, change),
            );
        }
        for (const entry of newTimelineEntries(update)) {
            this.dispatch(incidentId, "timelineEntryAdded", (on, ctx) =>
                on.timelineEntryAdded?.(ctx, entry),
            );
        }
        const rootCause = rootCauseChange(update);
        if (rootCause) {
            this.dispatch(incidentId, "rootCauseChanged", (on, ctx) =>
                on.rootCauseChanged?.(ctx, rootCause),
            );
        }
    }

    // ----------------------------------------------------------------------

    /** Checks the plugin list once, at startup, so a mistake fails loudly. */
    private register(): void {
        const names = new Set<string>();
        for (const plugin of this.plugins) {
            if (!plugin.name.trim()) throw new Error("A plugin needs a name.");
            if (names.has(plugin.name)) {
                throw new Error(
                    `Two plugins are named "${plugin.name}". Plugin names must be unique.`,
                );
            }
            names.add(plugin.name);
            for (const [name, command] of Object.entries(plugin.commands ?? {})) {
                if (!COMMAND_NAME.test(name)) {
                    throw new Error(
                        `Plugin "${plugin.name}": command "${name}" must be one lowercase word (a-z, 0-9, -).`,
                    );
                }
                if (RESERVED_COMMANDS.has(name)) {
                    throw new Error(
                        `Plugin "${plugin.name}": "@scribe ${name}" is built in and can't be replaced.`,
                    );
                }
                const existing = this.commands.get(name);
                if (existing) {
                    throw new Error(
                        `Plugins "${existing.plugin.name}" and "${plugin.name}" both define "@scribe ${name}".`,
                    );
                }
                this.commands.set(name, { plugin, help: command.help, args: command.args });
            }
        }
    }

    /**
     * Calls one handler on every plugin that has it. A handler that throws
     * (or rejects) is logged and skipped; the others still run.
     */
    private dispatch(
        incidentId: string,
        event: keyof PluginEvents,
        call: (on: PluginEvents, ctx: PluginContext) => unknown,
    ): void {
        const incident = this.deps.store.getIncident(incidentId);
        if (!incident) return;
        for (const plugin of this.plugins) {
            if (!plugin.on?.[event]) continue;
            if (incident.mode === "replay" && !plugin.runInReplay) continue;
            try {
                const result = call(plugin.on, this.context(plugin, incident));
                Promise.resolve(result).catch((error: unknown) =>
                    this.failed(plugin, event, error),
                );
            } catch (error) {
                this.failed(plugin, event, error);
            }
        }
    }

    private context(plugin: Plugin, incident: Incident): PluginContext {
        const { store, runtimes } = this.deps;
        const incidentId = incident.id;
        return {
            incident,
            mode: incident.mode,
            record: () => ({
                situation: store.getSituation(incidentId),
                timeline: store.listTimeline(incidentId).filter((entry) => !entry.supersededBy),
                actions: store.listActions(incidentId),
            }),
            say: async (text) => {
                await postToMeeting(this.deps, incidentId, text);
            },
            log: (message) => this.log(`[${plugin.name}] ${message}`),
            now: () => new Date(runtimes.get(incidentId).scheduler.now()),
        };
    }

    private failed(plugin: Plugin, what: string, error: unknown): void {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`[${plugin.name}] ${what} failed: ${message}`);
    }
}

// ---------------------------------------------------------------------------
// Turning a record update into plugin events
// ---------------------------------------------------------------------------

/**
 * Actions that are new, or whose owner, status or description changed.
 *
 * A rebuild gives every row a new ID, so a rebuilt action is matched to the
 * one before it by its description; an unchanged match is not reported again.
 */
export function actionChanges(update: RecordUpdate): ActionChange[] {
    const byId = new Map(update.before.actions.map((action) => [action.id, action]));
    const byText = new Map(
        update.before.actions.map((action) => [comparable(action.description), action]),
    );
    const changes: ActionChange[] = [];
    for (const action of update.actions) {
        const previous =
            byId.get(action.id) ??
            (update.rebuilt ? byText.get(comparable(action.description)) : undefined) ??
            null;
        if (previous && !actionDiffers(previous, action)) continue;
        changes.push({ action, previous });
    }
    return changes;
}

/** Entries not on the timeline before (matched by summary after a rebuild). */
export function newTimelineEntries(update: RecordUpdate): TimelineEntry[] {
    const ids = new Set(update.before.timeline.map((entry) => entry.id));
    const summaries = new Set(update.before.timeline.map((entry) => comparable(entry.summary)));
    return update.timeline.filter(
        (entry) =>
            !entry.supersededBy &&
            !ids.has(entry.id) &&
            !(update.rebuilt && summaries.has(comparable(entry.summary))),
    );
}

/** The root cause's status or statement changed. Unknown → unknown is not a change. */
export function rootCauseChange(update: RecordUpdate): RootCauseChange | null {
    if (!update.situation) return null;
    const rootCause = update.situation.rootCause;
    const previous = update.before.situation?.rootCause ?? null;
    const changed = previous
        ? previous.status !== rootCause.status || previous.statement !== rootCause.statement
        : !isUnknown(rootCause);
    return changed ? { rootCause, previous } : null;
}

function actionDiffers(a: ActionItem, b: ActionItem): boolean {
    return (
        a.owner !== b.owner ||
        a.status !== b.status ||
        comparable(a.description) !== comparable(b.description)
    );
}

function isUnknown(rootCause: RootCause): boolean {
    return rootCause.status === "unknown" && !rootCause.statement;
}

function comparable(text: string): string {
    return text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}
