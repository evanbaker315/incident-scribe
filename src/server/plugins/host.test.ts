import { describe, expect, it } from "vitest";
import type { ActionItem, Situation, TimelineEntry } from "../../shared/domain";
import type { RecordUpdate } from "../incidents/ports";
import { createHarness, START_MS, type Harness } from "../incidents/testing/fixtures";
import { actionTracker } from "./examples/actionTracker";
import { runbook } from "./examples/runbook";
import { COMMAND_TIMEOUT_MS, PluginHost } from "./host";
import { definePlugin, type Plugin } from "./plugin";

const AT = new Date(START_MS).toISOString();

function action(id: string, description: string, owner: string | null = null): ActionItem {
    return {
        id,
        incidentId: "inc1",
        description,
        owner,
        status: "open",
        evidence: ["U1"],
        quote: null,
        createdAt: AT,
        updatedAt: AT,
    };
}

function entry(id: string, summary: string): TimelineEntry {
    return {
        id,
        incidentId: "inc1",
        kind: "observation",
        summary,
        hypothesisStatus: null,
        speaker: "Sam",
        occurredAt: AT,
        evidence: ["U1"],
        quote: null,
        supersededBy: null,
        createdAt: AT,
        updatedAt: AT,
    };
}

function situation(status: "unknown" | "suspected", statement: string | null): Situation {
    return {
        incidentId: "inc1",
        briefing: "Checkout errors.",
        impact: null,
        mitigationStatus: null,
        openQuestions: ["Why did the pool run out?"],
        rootCause: { status, statement, evidence: [], quote: null },
        updatedAt: AT,
    };
}

function update(patch: Partial<RecordUpdate> = {}): RecordUpdate {
    return {
        rebuilt: false,
        before: { timeline: [], actions: [], situation: null },
        timeline: [],
        actions: [],
        situation: null,
        ...patch,
    };
}

function setup(plugins: Plugin[], mode: "live" | "replay" = "live") {
    const h = createHarness(null);
    h.store.updateIncident("inc1", { mode });
    const sent: string[] = [];
    h.runtime.chat = {
        sendToEveryone: async (text) => {
            sent.push(text);
            return { status: mode === "live" ? "accepted" : "simulated" };
        },
    };
    const logs: string[] = [];
    const host = new PluginHost(h.deps, plugins, {
        log: (line) => logs.push(line),
        timeoutScheduler: h.scheduler,
    });
    return { h, host, logs, sent };
}

/** Lets fire-and-forget handlers and their promise chains finish. */
async function settle(h: Harness) {
    await h.scheduler.advanceBy(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("PluginHost: registering plugins", () => {
    const command = { help: "h", run: () => "ok" };

    it("rejects two plugins with the same name", () => {
        const a = definePlugin({ name: "a", description: "" });
        expect(() => setup([a, a])).toThrow(/Two plugins are named "a"/);
    });

    it("rejects two plugins defining the same command, naming both", () => {
        const a = definePlugin({ name: "a", description: "", commands: { deploys: command } });
        const b = definePlugin({ name: "b", description: "", commands: { deploys: command } });
        expect(() => setup([a, b])).toThrow(/"a" and "b" both define "@scribe deploys"/);
    });

    it("does not let a plugin replace help, and requires one lowercase word", () => {
        const help = definePlugin({ name: "a", description: "", commands: { help: command } });
        const bad = definePlugin({
            name: "b",
            description: "",
            commands: { "Deploy Now": command },
        });
        expect(() => setup([help])).toThrow(/built in/);
        expect(() => setup([bad])).toThrow(/one lowercase word/);
    });
});

describe("PluginHost: events", () => {
    it("calls handlers with a context for the incident", async () => {
        const seen: string[] = [];
        const plugin = definePlugin({
            name: "listener",
            description: "",
            on: {
                utteranceAdded: (ctx, utterance) => {
                    seen.push(
                        `${ctx.mode} ${ctx.incident.id} ${utterance.text} ${ctx.now().toISOString()}`,
                    );
                    ctx.log("heard it");
                },
            },
        });
        const { h, host, logs } = setup([plugin]);
        const utterance = h.store.addUtterance("inc1", "Sam", "errors are up", AT);
        host.utteranceAdded("inc1", utterance);
        await settle(h);

        expect(seen).toEqual([`live inc1 errors are up ${AT}`]);
        expect(logs).toEqual(["[listener] heard it"]);
    });

    it("skips plugins in a simulated incident unless they opt in", async () => {
        const calls: string[] = [];
        const make = (name: string, runInReplay?: boolean) =>
            definePlugin({
                name,
                description: "",
                runInReplay,
                on: { stateChanged: () => void calls.push(name) },
            });
        const { h, host } = setup([make("external"), make("safe", true)], "replay");
        host.stateChanged("inc1", h.store.getIncident("inc1")!);
        await settle(h);
        expect(calls).toEqual(["safe"]);
    });

    it("keeps going when a handler throws or rejects, and logs which plugin failed", async () => {
        const calls: string[] = [];
        const throws = definePlugin({
            name: "throws",
            description: "",
            on: {
                stateChanged: () => {
                    throw new Error("boom");
                },
            },
        });
        const rejects = definePlugin({
            name: "rejects",
            description: "",
            on: { stateChanged: async () => Promise.reject(new Error("later boom")) },
        });
        const fine = definePlugin({
            name: "fine",
            description: "",
            on: { stateChanged: () => void calls.push("fine") },
        });
        const { h, host, logs } = setup([throws, rejects, fine]);
        host.stateChanged("inc1", h.store.getIncident("inc1")!);
        await settle(h);

        expect(calls).toEqual(["fine"]);
        expect(logs).toEqual([
            "[throws] stateChanged failed: boom",
            "[rejects] stateChanged failed: later boom",
        ]);
    });

    it("lets a plugin read the current record and post to the meeting", async () => {
        const plugin = definePlugin({
            name: "poster",
            description: "",
            on: {
                stateChanged: async (ctx) => {
                    const questions = ctx.record().situation?.openQuestions ?? [];
                    await ctx.say(`Open: ${questions.join(", ")}`);
                },
            },
        });
        const { h, host, sent } = setup([plugin]);
        h.store.situations.set("inc1", situation("unknown", null));
        host.stateChanged("inc1", h.store.getIncident("inc1")!);
        await settle(h);

        expect(sent).toEqual(["Open: Why did the pool run out?"]);
        expect(h.store.listChat("inc1").at(-1)).toMatchObject({
            direction: "outbound",
            kind: "answer",
            status: "accepted",
        });
    });
});

describe("PluginHost: record events", () => {
    function capture() {
        const events: string[] = [];
        const plugin = definePlugin({
            name: "watch",
            description: "",
            on: {
                actionChanged: (_ctx, { action, previous }) =>
                    void events.push(
                        `action ${action.id} owner=${action.owner} previous=${previous ? previous.owner : "new"}`,
                    ),
                timelineEntryAdded: (_ctx, e) => void events.push(`entry ${e.id}`),
                rootCauseChanged: (_ctx, { rootCause, previous }) =>
                    void events.push(`root ${previous?.status ?? "none"} -> ${rootCause.status}`),
            },
        });
        return { events, ...setup([plugin]) };
    }

    it("reports a new action, then the later owner assignment with the previous version", async () => {
        const { h, host, events } = capture();
        const unowned = action("A1", "Check the database connection metrics");
        host.recordUpdated("inc1", update({ actions: [unowned] }));
        host.recordUpdated(
            "inc1",
            update({
                before: { timeline: [], actions: [unowned], situation: null },
                actions: [{ ...unowned, owner: "Alex" }],
            }),
        );
        // The same row again, unchanged: nothing to report.
        host.recordUpdated(
            "inc1",
            update({
                before: { timeline: [], actions: [{ ...unowned, owner: "Alex" }], situation: null },
                actions: [{ ...unowned, owner: "Alex" }],
            }),
        );
        await settle(h);
        expect(events).toEqual([
            "action A1 owner=null previous=new",
            "action A1 owner=Alex previous=null",
        ]);
    });

    it("does not report rebuilt rows again when only their IDs changed", async () => {
        const { h, host, events } = capture();
        host.recordUpdated(
            "inc1",
            update({
                rebuilt: true,
                before: {
                    timeline: [entry("T1", "Error rate rose to 35%")],
                    actions: [action("A1", "Check the database metrics.", "Alex")],
                    situation: null,
                },
                timeline: [entry("T7", "error rate rose to 35%"), entry("T8", "Rollback started")],
                actions: [
                    action("A5", "check the database metrics", "Alex"),
                    action("A6", "Page the database team", null),
                ],
            }),
        );
        await settle(h);
        expect(events).toEqual(["action A6 owner=null previous=new", "entry T8"]);
    });

    it("reports a rebuilt action whose owner changed", async () => {
        const { h, host, events } = capture();
        host.recordUpdated(
            "inc1",
            update({
                rebuilt: true,
                before: {
                    timeline: [],
                    actions: [action("A1", "Roll back", null)],
                    situation: null,
                },
                actions: [action("A4", "Roll back", "Jordan")],
            }),
        );
        await settle(h);
        expect(events).toEqual(["action A4 owner=Jordan previous=null"]);
    });

    it("reports the root cause only when it moves", async () => {
        const { h, host, events } = capture();
        host.recordUpdated("inc1", update({ situation: situation("unknown", null) }));
        host.recordUpdated(
            "inc1",
            update({
                before: { timeline: [], actions: [], situation: situation("unknown", null) },
                situation: situation("suspected", "connection pool exhaustion"),
            }),
        );
        host.recordUpdated(
            "inc1",
            update({
                before: {
                    timeline: [],
                    actions: [],
                    situation: situation("suspected", "connection pool exhaustion"),
                },
                situation: situation("suspected", "connection pool exhaustion"),
            }),
        );
        await settle(h);
        expect(events).toEqual(["root unknown -> suspected"]);
    });
});

describe("PluginHost: commands", () => {
    it("runs a command and lists it in generated help", async () => {
        const { host } = setup([runbook]);
        expect(host.has("runbook")).toBe(true);
        await expect(host.run("inc1", "runbook", { args: "", asker: "Alex" })).resolves.toBe(
            "Runbook for payments-api: https://wiki.example.com/runbooks/payments-api",
        );
        expect(host.helpText(true)).toBe(
            [
                "Incident Scribe commands:",
                '- "@scribe runbook": link to this service\'s runbook',
                'Or "@scribe" followed by a question about this incident.',
            ].join("\n"),
        );
    });

    it("shows a command's arguments in help", () => {
        const deploys = definePlugin({
            name: "deploys",
            description: "",
            commands: { deploys: { help: "recent deploys", args: "<hours>", run: () => "none" } },
        });
        const { host } = setup([deploys]);
        expect(host.takesArgs("deploys")).toBe(true);
        expect(host.helpText(false)).toBe(
            ["Incident Scribe commands:", '- "@scribe deploys <hours>": recent deploys'].join("\n"),
        );
    });

    it("answers with an error when a command throws, returns nothing, or times out", async () => {
        const broken = definePlugin({
            name: "broken",
            description: "",
            commands: {
                throws: {
                    help: "",
                    run: () => {
                        throw new Error("tracker is down");
                    },
                },
                empty: { help: "", run: () => "  " },
                hangs: { help: "", run: () => new Promise<string>(() => undefined) },
            },
        });
        const { h, host, logs } = setup([broken]);
        const input = { args: "", asker: "Alex" };

        await expect(host.run("inc1", "throws", input)).resolves.toBe(
            'Sorry, "@scribe throws" failed. Try "@scribe status".',
        );
        await expect(host.run("inc1", "empty", input)).resolves.toMatch(/failed/);
        const hanging = host.run("inc1", "hangs", input);
        await h.scheduler.advanceBy(COMMAND_TIMEOUT_MS);
        await expect(hanging).resolves.toBe('Sorry, "@scribe hangs" failed. Try "@scribe status".');
        expect(logs).toEqual([
            '[broken] command "throws" failed: tracker is down',
            '[broken] command "empty" failed: the command returned no text',
            '[broken] command "hangs" failed: timed out after 10s',
        ]);
    });

    it("times out on real time, even when a simulated incident's clock is not moving", async () => {
        const h = createHarness(null); // replay incident on a VirtualScheduler nobody advances
        const hangs = definePlugin({
            name: "hangs",
            description: "",
            runInReplay: true,
            commands: { hangs: { help: "", run: () => new Promise<string>(() => undefined) } },
        });
        const host = new PluginHost(h.deps, [hangs], {
            log: () => undefined,
            commandTimeoutMs: 20,
        });
        await expect(host.run("inc1", "hangs", { args: "", asker: "you" })).resolves.toMatch(
            /failed/,
        );
    });

    it("does not run a plugin's command in a simulated incident unless it opts in", async () => {
        const external = definePlugin({
            name: "pager",
            description: "",
            commands: { page: { help: "page on-call", run: () => "paged" } },
        });
        const { host } = setup([external, runbook], "replay");
        await expect(host.run("inc1", "page", { args: "", asker: "Alex" })).resolves.toBe(
            '"@scribe page" isn\'t available in the simulation.',
        );
        await expect(host.run("inc1", "runbook", { args: "", asker: "Alex" })).resolves.toMatch(
            /^Runbook for payments-api/,
        );
    });
});

describe("example: action tracker", () => {
    it("files a ticket when an action gets an owner, whenever that happens", async () => {
        const { h, host, logs } = setup([actionTracker]);
        const unowned = action("A1", "Check the database connection metrics");
        const owned = action("A2", "Start the rollback to 2.13", "Jordan");
        host.recordUpdated("inc1", update({ actions: [unowned, owned] }));
        host.recordUpdated(
            "inc1",
            update({
                before: { timeline: [], actions: [unowned, owned], situation: null },
                actions: [
                    { ...unowned, owner: "Alex" },
                    { ...owned, status: "done" },
                ],
            }),
        );
        await settle(h);
        expect(logs).toEqual([
            "[action-tracker] TICKET for Jordan: Start the rollback to 2.13",
            "[action-tracker] TICKET for Alex: Check the database connection metrics",
        ]);
    });
});
