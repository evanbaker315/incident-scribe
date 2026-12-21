import type { Server } from "node:http";
import type { Capabilities } from "../shared/api";
import { createServer } from "./app";
import { liveMode, loadEnv } from "./config/env";
import type { LlmProvider } from "./llm/provider";

/**
 * Starts Incident Scribe: two listeners in one process.
 *
 *   WEBHOOK_PORT  0.0.0.0    Recall webhooks only. The one port a tunnel forwards.
 *   APP_PORT      127.0.0.1  Dashboard API, live stream and dashboard. Never public.
 */
async function main(): Promise<void> {
    const env = loadEnv();

    // MODEL SEAM: replace with the configured provider (or null with a reason)
    // once the LLM module is wired. Without a model, live incidents run in
    // transcript-only mode.
    const llm: LlmProvider | null = null;
    const llmStatus: Capabilities["llm"] = {
        mode: "none",
        model: null,
        reason: "model provider not wired yet",
    };

    const server = createServer({ env, llm, llmStatus });

    const webhookListener = server.webhookApp.listen(env.WEBHOOK_PORT, "0.0.0.0");
    const apiListener = server.apiApp.listen(env.APP_PORT, "127.0.0.1");
    await Promise.all([listening(webhookListener), listening(apiListener)]);

    const live = liveMode(env);
    console.log(`Incident Scribe`);
    console.log(`  dashboard API  http://127.0.0.1:${env.APP_PORT}`);
    console.log(
        `  webhooks       http://0.0.0.0:${env.WEBHOOK_PORT}/webhooks/recall/{realtime,status}`,
    );
    console.log(
        `  live capture   ${live.enabled ? `enabled (${env.RECALL_REGION})` : `disabled: ${live.reason}`}`,
    );
    console.log(`  model          ${llmStatus.model ?? `none: ${llmStatus.reason}`}`);

    await server.recover();

    const shutdown = () => {
        webhookListener.close();
        apiListener.close();
        // SSE connections stay open until closed, so do not wait on them.
        apiListener.closeAllConnections();
        server.db.close();
        process.exit(0);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
}

function listening(server: Server): Promise<void> {
    return new Promise((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
    });
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
