import { RealScheduler, type Scheduler } from "../lib/clock";
import type { LlmProvider } from "../llm/provider";
import type { RecallClient } from "../recall/client";
import type {
    ChatSendResult,
    ChatSender,
    IncidentReader,
    IncidentRuntime,
    RuntimeRegistry,
} from "./ports";

/**
 * Hands each incident the scheduler, model and chat sender it should use.
 *
 * Live incidents get the server's defaults: one shared RealScheduler, the
 * configured model (or none) and a sender that posts through Recall. Replay
 * registers its own runtime per incident, with a VirtualScheduler, the mock
 * model and a sender that only records.
 */
export class Runtimes implements RuntimeRegistry {
    private readonly custom = new Map<string, IncidentRuntime>();
    private readonly liveRuntimes = new Map<string, IncidentRuntime>();
    private readonly scheduler: Scheduler;

    constructor(
        private readonly args: {
            store: Pick<IncidentReader, "getIncident">;
            /** null when live mode is not configured. */
            client: RecallClient | null;
            llm: LlmProvider | null;
            /** Defaults to `llm`. */
            postmortemLlm?: LlmProvider | null;
            scheduler?: Scheduler;
        },
    ) {
        this.scheduler = args.scheduler ?? new RealScheduler();
    }

    get(incidentId: string): IncidentRuntime {
        const custom = this.custom.get(incidentId);
        if (custom) return custom;

        let live = this.liveRuntimes.get(incidentId);
        if (!live) {
            live = {
                scheduler: this.scheduler,
                llm: this.args.llm,
                postmortemLlm: this.args.postmortemLlm ?? this.args.llm,
                chat: new RecallChatSender(
                    incidentId,
                    this.args.store,
                    this.args.client,
                    this.scheduler,
                ),
            };
            this.liveRuntimes.set(incidentId, live);
        }
        return live;
    }

    /** Use this runtime for one incident instead of the live default (replay does this). */
    register(incidentId: string, runtime: IncidentRuntime): void {
        this.custom.set(incidentId, runtime);
    }

    /** Forget an incident's runtime, e.g. after it is deleted. */
    unregister(incidentId: string): void {
        this.custom.delete(incidentId);
        this.liveRuntimes.delete(incidentId);
    }
}

/**
 * Posts to the meeting through Recall. The bot ID is looked up at send time,
 * not when the runtime is created, because a runtime can be handed out
 * before Create Bot has returned.
 */
class RecallChatSender implements ChatSender {
    constructor(
        private readonly incidentId: string,
        private readonly store: Pick<IncidentReader, "getIncident">,
        private readonly client: RecallClient | null,
        private readonly scheduler: Scheduler,
    ) {}

    async sendToEveryone(text: string): Promise<ChatSendResult> {
        if (!this.client) {
            throw new Error("Live mode is not configured, so no chat message can be sent.");
        }
        const botId = this.store.getIncident(this.incidentId)?.botId;
        if (!botId) {
            throw new Error("This incident has no Recall bot yet, so no chat message can be sent.");
        }
        await this.client.sendChatToEveryone(botId, text, { scheduler: this.scheduler });
        return { status: "accepted" };
    }
}
