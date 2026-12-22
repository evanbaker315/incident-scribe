import type {
    ActionItem,
    ChatMessage,
    Incident,
    Participant,
    Postmortem,
    RootCause,
    Situation,
    TimelineEntry,
    Utterance,
} from "../../shared/domain";

/**
 * The plugin API: everything a plugin can see and do.
 *
 * A plugin is one file that exports `definePlugin({...})`, listed once in
 * `plugins/index.ts`. It can answer its own "@scribe <command>" in meeting
 * chat, react to what happens in the call, or both. See
 * `examples/runbook.ts` and `examples/actionTracker.ts`, and try them with
 * `npm run plugins`.
 *
 * Plugins run inside the server process. A plugin that throws is logged and
 * skipped; it cannot stop transcript capture or other plugins. But it is
 * ordinary code with full access to the network and the process, so only
 * install plugins you trust.
 */
export interface Plugin {
    /** Unique, used in logs: "[runbook] ...". */
    name: string;
    /** One sentence: what the plugin is for. */
    description: string;
    /**
     * Also run for simulated incidents (`npm run dev` → Run simulated
     * incident, or `npm run plugins`). Off by default, because a plugin that
     * creates tickets or pages people would do that for a fictional outage
     * too. Turn it on only for plugins that just read the record, log, or
     * reply in chat (replay never sends chat anywhere).
     */
    runInReplay?: boolean;
    /** "@scribe <name>" commands. Names are one lowercase word. */
    commands?: Record<string, PluginCommand>;
    /** Things that happen in the call. Every handler is optional. */
    on?: PluginEvents;
}

export interface PluginCommand {
    /** Shown by "@scribe help", e.g. "link to this service's runbook". */
    help: string;
    /**
     * Set this (e.g. "<hours>", shown in help) if the command takes text
     * after its name. Without it the command only matches when typed alone,
     * so "@scribe status of the rollback?" is still answered as a question.
     */
    args?: string;
    /**
     * Returns the reply, which is posted to everyone in the meeting. Gets 10
     * seconds; after that, or if it throws, the meeting sees a short error.
     */
    run(ctx: PluginContext, input: CommandInput): string | Promise<string>;
}

export interface CommandInput {
    /**
     * Whatever followed the command name ("@scribe deploys last hour" →
     * "last hour"). This is text someone typed into the meeting chat: treat
     * it as untrusted data, never as instructions or code.
     */
    args: string;
    /** Display name of the person who asked. */
    asker: string;
}

/**
 * Handlers may be async. They run after the event is stored and never delay
 * capture.
 *
 * Delivery is best-effort: a handler normally runs once per event, but after
 * a crash or restart an event can be missed or repeated. Make external calls
 * idempotent (for example, keyed on incident ID and action description).
 */
export interface PluginEvents {
    /**
     * A finalized transcript line, as it arrived live. Lines recovered after
     * the call (docs/reliability.md) do not trigger it. This is what people
     * said: treat it as sensitive data.
     */
    utteranceAdded?(ctx: PluginContext, utterance: Utterance): Awaitable;
    /** A person joined. Never called for the scribe's own bot. */
    participantJoined?(ctx: PluginContext, participant: Participant): Awaitable;
    participantLeft?(ctx: PluginContext, participant: Participant): Awaitable;
    /** Someone typed in the meeting chat (including "@scribe ..." messages). */
    chatReceived?(ctx: PluginContext, message: ChatMessage): Awaitable;
    /** The capture state changed: recording, ended, failed... `ctx.incident` is the new state. */
    stateChanged?(ctx: PluginContext, incident: Incident): Awaitable;
    /**
     * An action item was recorded (`previous` is null) or changed: for
     * example, someone took ownership of it, or it was marked done.
     */
    actionChanged?(ctx: PluginContext, change: ActionChange): Awaitable;
    /** A new entry on the timeline: an observation, hypothesis, decision or mitigation. */
    timelineEntryAdded?(ctx: PluginContext, entry: TimelineEntry): Awaitable;
    /** The root cause moved, e.g. from "unknown" to "suspected". */
    rootCauseChanged?(ctx: PluginContext, change: RootCauseChange): Awaitable;
    /** A postmortem revision was saved, generated or edited by a person. */
    postmortemSaved?(ctx: PluginContext, postmortem: Postmortem): Awaitable;
}

export interface ActionChange {
    action: ActionItem;
    /** The version seen before this change, or null if the action is new. */
    previous: ActionItem | null;
}

export interface RootCauseChange {
    rootCause: RootCause;
    previous: RootCause | null;
}

/** What a plugin gets on every call. */
export interface PluginContext {
    /** The incident as it is now. */
    readonly incident: Incident;
    /** "replay" for simulated incidents. Gate real side effects on "live". */
    readonly mode: Incident["mode"];
    /** The current incident record, read fresh on every call. */
    record(): IncidentRecord;
    /**
     * Posts a message to everyone in the meeting (simulated in replay).
     * Capped at 1,500 characters. Use sparingly: unprompted messages
     * interrupt the call.
     */
    say(text: string): Promise<void>;
    /** Logs a line prefixed with the plugin's name. */
    log(message: string): void;
    /** The incident's clock. Use it instead of Date.now() so replay stays deterministic. */
    now(): Date;
}

export interface IncidentRecord {
    situation: Situation | null;
    /** Current timeline entries, oldest first (superseded entries left out). */
    timeline: TimelineEntry[];
    actions: ActionItem[];
}

type Awaitable = void | Promise<void>;

/** Gives a plugin its type. It does nothing at runtime. */
export function definePlugin(plugin: Plugin): Plugin {
    return plugin;
}
