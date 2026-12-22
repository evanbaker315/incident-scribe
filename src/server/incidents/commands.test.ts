import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../shared/domain";
import type { LlmProvider } from "../llm/provider";
import { builtinCommands } from "../plugins/builtin";
import { runbook } from "../plugins/examples/runbook";
import { PluginHost } from "../plugins/host";
import { definePlugin } from "../plugins/plugin";
import { CommandService, parseCommand } from "./commands";
import { createHarness, START_MS } from "./testing/fixtures";

const deploys = definePlugin({
    name: "deploys",
    description: "",
    commands: {
        deploys: {
            help: "recent deploys",
            args: "<hours>",
            run: (_ctx, { args }) => `last ${args}`,
        },
    },
});

function registry() {
    const h = createHarness(null);
    return new PluginHost(h.deps, [builtinCommands, runbook, deploys], { log: () => undefined });
}

describe("parseCommand", () => {
    const commands = registry();

    it("ignores messages not addressed to the scribe", () => {
        expect(parseCommand("joining late, reading the catch-up now", commands)).toBeNull();
        expect(parseCommand("email scribe@example.com", commands)).toBeNull();
    });

    it("recognizes help, built-in commands and their aliases", () => {
        expect(parseCommand("@scribe", commands)).toEqual({ kind: "help" });
        expect(parseCommand("@scribe help?", commands)).toEqual({ kind: "help" });
        expect(parseCommand("@scribe status", commands)).toEqual({
            kind: "command",
            name: "status",
            args: "",
        });
        expect(parseCommand("@Scribe: actions?", commands)).toMatchObject({ name: "actions" });
        expect(parseCommand("@scribe summary", commands)).toMatchObject({ name: "status" });
        expect(parseCommand("@scribe action items", commands)).toMatchObject({ name: "actions" });
    });

    it("recognizes plugin commands, with arguments only where the command takes them", () => {
        expect(parseCommand("@scribe Runbook", commands)).toMatchObject({ name: "runbook" });
        expect(parseCommand("@scribe deploys last 2 hours", commands)).toEqual({
            kind: "command",
            name: "deploys",
            args: "last 2 hours",
        });
        expect(parseCommand("@scribe status of the rollback?", commands)).toEqual({
            kind: "question",
            question: "status of the rollback?",
        });
    });

    it("treats anything else as a question, capped in length", () => {
        expect(parseCommand("@scribe what has been tried?", commands)).toEqual({
            kind: "question",
            question: "what has been tried?",
        });
        const long = parseCommand(`@scribe ${"x".repeat(2_000)}`, commands);
        expect(long?.kind === "question" && long.question.length).toBe(500);
    });
});

describe("CommandService", () => {
    function setup(llm: LlmProvider | null = null) {
        const h = createHarness(llm);
        h.store.updateIncident("inc1", { mode: "live" });
        const sent: string[] = [];
        h.runtime.chat = {
            sendToEveryone: async (text) => {
                sent.push(text);
                return { status: "accepted" };
            },
        };
        const host = new PluginHost(h.deps, [builtinCommands, runbook], { log: () => undefined });
        const service = new CommandService(h.deps, "Incident Scribe", host);
        let n = 0;
        const chat = async (text: string, sender = "Alex Kim") => {
            const message: ChatMessage = {
                id: `c${++n}`,
                incidentId: "inc1",
                direction: "inbound",
                kind: "participant",
                sender,
                recipients: "everyone",
                text,
                status: "received",
                error: null,
                createdAt: new Date(START_MS).toISOString(),
            };
            service.chatReceived("inc1", message);
            await new Promise((resolve) => setTimeout(resolve, 0));
            await h.scheduler.advanceBy(6_000); // past the answer cooldown
        };
        return { h, sent, chat };
    }

    it("answers a plugin command in the meeting and stores the answer", async () => {
        const { h, sent, chat } = setup();
        await chat("@scribe runbook");
        expect(sent).toEqual([
            "Runbook for payments-api: https://wiki.example.com/runbooks/payments-api",
        ]);
        expect(h.store.listChat("inc1").at(-1)).toMatchObject({
            kind: "answer",
            status: "accepted",
        });
    });

    it("generates help from every registered command", async () => {
        const { sent, chat } = setup();
        await chat("@scribe help");
        expect(sent[0]).toContain('"@scribe status": the current situation');
        expect(sent[0]).toContain('"@scribe actions": open action items and their owners');
        expect(sent[0]).toContain('"@scribe runbook": link to this service\'s runbook');
        expect(sent[0]).not.toContain("question"); // no model configured
    });

    it("answers built-in actions through the plugin API", async () => {
        const { h, sent, chat } = setup();
        h.store.actions.set("inc1", [
            {
                id: "A1",
                incidentId: "inc1",
                description: "Start the rollback",
                owner: "Jordan",
                status: "open",
                evidence: ["U1"],
                quote: null,
                createdAt: "",
                updatedAt: "",
            },
        ]);
        await chat("@scribe actions");
        expect(sent).toEqual(["Open actions:\n- Start the rollback (Jordan)"]);
    });

    it("without a model, answers a question by listing the commands", async () => {
        const { sent, chat } = setup();
        await chat("@scribe what has been tried?");
        expect(sent[0]).toMatch(/^No model is configured, so I can only answer commands\./);
        expect(sent[0]).toContain("@scribe runbook");
    });

    it("never answers its own messages", async () => {
        const { sent, chat } = setup();
        await chat("@scribe status", "Incident Scribe");
        expect(sent).toEqual([]);
    });
});
