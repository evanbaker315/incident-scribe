import { fileURLToPath } from "node:url";
import express, { type ErrorRequestHandler, type Express } from "express";
import type { Capabilities } from "../shared/api";
import { liveMode, publicBaseUrl, type Env } from "./config/env";
import { Diagnostics } from "./diagnostics/diagnostics";
import { createDiagnosticsRouter } from "./http/diagnosticsRoutes";
import { createApiApp, type ManualActions } from "./http/api";
import { createPostmortemRouter } from "./http/postmortems";
import { createOutputsRouter } from "./http/outputsApi";
import { createRetentionRouter } from "./http/retentionRoutes";
import { Analyzer } from "./incidents/analyzer";
import { CaptionService } from "./incidents/captions";
import { CatchupService } from "./incidents/catchup";
import { CommandService } from "./incidents/commands";
import { DEFAULT_FINALIZE_OPTIONS, Finalizer } from "./incidents/finalize";
import { HookHub } from "./incidents/hooks";
import { Ingest } from "./incidents/ingest";
import { BotLifecycle } from "./incidents/lifecycle";
import type { WorkflowDeps } from "./incidents/ports";
import { generatePostmortem } from "./incidents/postmortem";
import { Reconciler } from "./incidents/reconcile";
import { RecallMedia } from "./incidents/retention";
import { Runtimes } from "./incidents/runtime";
import { ReplayRunner } from "./replay/runner";
import { IncidentBus } from "./lib/bus";
import { RealScheduler, type Scheduler } from "./lib/clock";
import type { LlmProvider } from "./llm/provider";
import { RecallClient } from "./recall/client";
import { createRecallWebhookRouter, RecallWebhookInbox } from "./recall/webhooks";
import { openDatabase, type Db } from "./store/db";
import { DiagnosticsStore } from "./store/diagnosticsStore";
import { SqliteIncidentStore } from "./store/incidentStore";
import { PayloadExpiry } from "./store/payloadExpiry";
import { OutputDeliveryStore } from "./store/outputDeliveries";
import { createOutputTargets, OutputService } from "./outputs/service";
import { WebhookEventStore } from "./store/webhookEvents";
import { PluginHost, type PluginHostOptions } from "./plugins/host";
import { plugins as defaultPlugins } from "./plugins";
import type { Plugin } from "./plugins/plugin";

/**
 * Builds the whole server from its parts. index.ts starts it; tests build it
 * with an in-memory database.
 *
 * Follow one event through the code:
 *   recall/webhooks.ts    verify, store as pending, 200, then process
 *   incidents/ingest.ts   write utterances, participants, chat, status
 *   incidents/hooks.ts    tell the analyzer, catch-up and finalizer
 *   http/sse.ts           push each change to the dashboard
 */

export interface ServerOptions {
    env: Env;
    /** Defaults to env.DATABASE_PATH. Use ":memory:" in tests. */
    databasePath?: string;
    /** The model for incident analysis, or null for transcript-only mode. */
    llm: LlmProvider | null;
    /** Optional separate model for the postmortem narrative. */
    postmortemLlm?: LlmProvider | null;
    /** What /api/health reports about the model. */
    llmStatus: Capabilities["llm"];
    /** Overrides for tests. */
    recallFetch?: typeof fetch;
    scheduler?: Scheduler;
    now?: () => number;
    /** Built dashboard to serve; null to serve none. Defaults to dist/web. */
    dashboardDir?: string | null;
    /** Plugins to run. Defaults to the list in plugins/index.ts. */
    plugins?: Plugin[];
    /** Where plugin log lines go. Defaults to the console. */
    pluginLog?: PluginHostOptions["log"];
}

const DEFAULT_DASHBOARD_DIR = fileURLToPath(new URL("../../dist/web", import.meta.url));

export interface IncidentScribeServer {
    db: Db;
    store: SqliteIncidentStore;
    webhookEvents: WebhookEventStore;
    /** Model calls, analysis batches and signature rejections, for the diagnostics page. */
    diagnostics: DiagnosticsStore;
    bus: IncidentBus;
    hooks: HookHub;
    runtimes: Runtimes;
    client: RecallClient | null;
    ingest: Ingest;
    inbox: RecallWebhookInbox;
    lifecycle: BotLifecycle;
    /** Slack and Discord posts for incidents that opted in. */
    outputs: OutputService;
    /** The plugins from plugins/index.ts and the @scribe command registry. */
    plugins: PluginHost;
    /** Actions the API calls for replay, catch-up and postmortem; filled in below. */
    manual: Partial<ManualActions>;
    /** Public listener: Recall webhook routes only. */
    webhookApp: Express;
    /** Local listener: dashboard API, SSE and the built dashboard. */
    apiApp: Express;
    /** Runs the simulated incident. */
    replay: ReplayRunner;
    /** Replaces old stored webhook bodies with {"expired":true}. */
    payloadExpiry: PayloadExpiry;
    /** Recovery work to run once at startup. */
    recover(): Promise<void>;
}

export function createServer(options: ServerOptions): IncidentScribeServer {
    const { env } = options;
    const live = liveMode(env);
    const publicUrl = publicBaseUrl(env);

    const db = openDatabase(options.databasePath ?? env.DATABASE_PATH);
    const bus = new IncidentBus();
    const hooks = new HookHub();

    // The store stamps records with the incident's own clock, so a replayed
    // incident gets simulated times. `runtimes` is declared just below; the
    // function only runs after both exist.
    const store: SqliteIncidentStore = new SqliteIncidentStore(db, {
        now: (incidentId): number =>
            incidentId ? runtimes.get(incidentId).scheduler.now() : (options.now ?? Date.now)(),
    });
    const webhookEvents = new WebhookEventStore(db);
    const payloadExpiry = new PayloadExpiry(
        webhookEvents,
        {
            unmatchedAfterHours: env.EXPIRE_UNMATCHED_PAYLOADS_AFTER_HOURS,
            processedAfterHours: env.EXPIRE_PROCESSED_PAYLOADS_AFTER_HOURS,
        },
        options.now,
    );
    const diagnostics = new DiagnosticsStore(db);

    const client =
        live.enabled && env.RECALL_REGION && env.RECALL_API_KEY
            ? new RecallClient({
                  region: env.RECALL_REGION,
                  apiKey: env.RECALL_API_KEY,
                  fetch: options.recallFetch,
              })
            : null;

    const runtimes: Runtimes = new Runtimes({
        store,
        client,
        llm: options.llm,
        postmortemLlm: options.postmortemLlm,
        scheduler: options.scheduler,
        modelCalls: diagnostics,
    });

    const captions = new CaptionService({ store, bus, runtimes }); // partial transcripts -> live captions
    const ingest = new Ingest({ store, bus, hooks, runtimes, captions, botName: env.BOT_NAME });
    const inbox = new RecallWebhookInbox({
        events: webhookEvents,
        store,
        ingest,
        secret: env.RECALL_WEBHOOK_SECRET ?? "",
        now: options.now,
        rejections: diagnostics,
    });
    // Optional Slack and Discord posts. Webhook URLs stay inside the targets.
    const outputs = new OutputService({
        store,
        bus,
        runtimes,
        deliveries: new OutputDeliveryStore(db),
        targets: createOutputTargets(env),
        replaySendsOutputs: env.REPLAY_SEND_OUTPUTS,
        retryScheduler: options.scheduler ?? new RealScheduler(),
    });
    const outputsCapabilities = outputs.capabilities();

    const lifecycle = new BotLifecycle({
        store,
        bus,
        hooks,
        runtimes,
        client,
        publicUrl: live.enabled ? publicUrl : null,
        liveDisabledReason: live.reason,
        botName: env.BOT_NAME,
        analysisMode: options.llm ? options.llm.name : "none",
        unmatched: inbox,
        outputsConfigured: {
            slack: outputsCapabilities.slack.configured,
            discord: outputsCapabilities.discord.configured,
        },
    });

    // The incident workflow. Ingest notifies these through the hook hub after
    // it has stored something; each does its work asynchronously.
    const deps: WorkflowDeps = { store, bus, runtimes, hooks };
    const analyzer = new Analyzer(deps); //            new utterances -> timeline, actions, situation
    const catchup = new CatchupService(deps); //       late joiner -> briefing in meeting chat
    // Plugins: "@scribe <command>" and reactions to the call (plugins/index.ts)
    const pluginHost = new PluginHost(deps, options.plugins ?? defaultPlugins, {
        log: options.pluginLog,
    });
    const commands = new CommandService(deps, env.BOT_NAME, pluginHost); // "@scribe ..." in chat -> answer
    // transcript.done -> fill in lines that never arrived live, rebuild the record
    const reconciler = new Reconciler({ ...deps, store }, client, analyzer);
    const finalizer = new Finalizer(
        //                 call ended -> postmortem draft
        deps,
        analyzer,
        (incidentId, status) => generatePostmortem(deps, incidentId, status),
        (incidentId) => {
            const botId = store.getIncident(incidentId)?.botId;
            return botId ? webhookEvents.countPendingForBot(botId) : 0;
        },
        (incidentId) => releaseIncident(incidentId),
        DEFAULT_FINALIZE_OPTIONS,
        reconciler,
    );
    hooks.add(analyzer);
    hooks.add(reconciler);
    hooks.add(catchup);
    hooks.add(commands);
    hooks.add(finalizer);
    hooks.add(captions);
    hooks.add(pluginHost);
    hooks.add(outputs); //                              recording, catch-up, postmortem -> Slack/Discord

    // Each workflow module keeps timers and small caches per incident. Release
    // them once an incident is finished (the finalizer calls this when its
    // last follow-up is done) or deleted, so a long-running server does not
    // hold on to every incident it has ever seen.
    function releaseIncident(incidentId: string): void {
        analyzer.dispose(incidentId);
        catchup.dispose(incidentId);
        commands.dispose(incidentId);
        finalizer.dispose(incidentId);
        captions.dispose(incidentId);
    }
    // A failed incident never reaches the finalizer, so release it here.
    hooks.add({
        stateChanged: (incidentId, incident) => {
            if (incident.state === "failed") releaseIncident(incidentId);
        },
    });

    const replay = new ReplayRunner({ store, runtimes, ingest });

    // Actions the dashboard can trigger.
    const manual: Partial<ManualActions> = {
        startReplay: (speed) => replay.start(speed),
        sendCatchup: (incidentId) => catchup.sendNow(incidentId),
        regeneratePostmortem: (incidentId) => finalizer.regenerate(incidentId),
    };

    const capabilities = (): Capabilities => ({
        live: { enabled: live.enabled, reason: live.reason, region: env.RECALL_REGION ?? null },
        llm: options.llmStatus,
        outputs: outputsCapabilities,
    });

    const webhookApp = express();
    webhookApp.disable("x-powered-by");
    webhookApp.use(createRecallWebhookRouter(inbox));
    // Everything else on the public port is a 404 with no detail.
    webhookApp.use((_req, res) => {
        res.status(404).json({ error: "not found" });
    });
    // Without this, Express answers errors (a malformed or oversized body,
    // for example) with an HTML page that includes the stack trace. The
    // public port gives away nothing about the server.
    webhookApp.use(((error, _req, res, _next) => {
        void _next;
        const status = Number((error as { status?: unknown })?.status);
        if (status >= 400 && status < 500) {
            res.status(status).json({ error: "bad request" });
            return;
        }
        console.error("[webhooks] unhandled error", error);
        res.status(500).json({ error: "internal error" });
    }) satisfies ErrorRequestHandler);

    const apiApp = createApiApp({
        store,
        bus,
        lifecycle,
        incidentDeleted: (incidentId) => {
            releaseIncident(incidentId);
            runtimes.unregister(incidentId);
        },
        capabilities,
        manual,
        routers: [
            createDiagnosticsRouter(
                new Diagnostics({
                    store: diagnostics,
                    incidents: store,
                    redact: {
                        tunnelHost:
                            publicUrl && URL.canParse(publicUrl)
                                ? new URL(publicUrl).hostname
                                : null,
                    },
                    region: env.RECALL_REGION ?? null,
                    botName: env.BOT_NAME,
                }),
            ),
            createPostmortemRouter({ store, bus, hooks }),
            createOutputsRouter(outputs),
            createRetentionRouter({
                store,
                media: new RecallMedia({
                    store,
                    bus,
                    runtimes,
                    client,
                    isReconciling: (incidentId) => reconciler.isRunning(incidentId),
                }),
            }),
        ],
        dashboardDir:
            options.dashboardDir === undefined ? DEFAULT_DASHBOARD_DIR : options.dashboardDir,
    });

    return {
        db,
        store,
        webhookEvents,
        diagnostics,
        bus,
        hooks,
        runtimes,
        client,
        ingest,
        inbox,
        lifecycle,
        outputs,
        plugins: pluginHost,
        manual,
        replay,
        payloadExpiry,
        webhookApp,
        apiApp,
        async recover() {
            // Slack/Discord sends cut off by the restart may or may not have
            // gone out; mark them ambiguous rather than resend them.
            outputs.recoverInterrupted();
            // Events stored before a crash or restart, in arrival order.
            await inbox.resumePending();
            // Incidents whose Create Bot outcome was never recorded.
            await lifecycle.reconcileRequesting();
            // Old webhook bodies, now and every hour after.
            payloadExpiry.runOnce();
            payloadExpiry.startHourly();
            // Reconciliations cut off by the restart. Before the finalizer,
            // which waits for a running one before writing the postmortem.
            reconciler.resumeInterrupted();
            // Incidents whose postmortem was not written: the finalizer's wait
            // and its model call do not survive a restart, so start them over.
            for (const incident of store.listIncidentsInState("finalizing")) {
                store.updateIncident(incident.id, { state: "ending" });
            }
            for (const incident of store.listIncidentsInState("ending")) {
                // Not awaited: finalizing can wait up to a minute and a half.
                finalizer.finalize(incident.id).catch((error: unknown) => {
                    console.error("[recover] finalize failed", error);
                });
            }
        },
    };
}
