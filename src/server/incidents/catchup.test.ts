import { describe, expect, it } from "vitest";
import type {
    ChatMessage,
    Incident,
    Participant,
    Situation,
    TimelineEntry,
    Utterance,
} from "../../shared/domain";
import { IncidentBus } from "../lib/bus";
import { VirtualScheduler } from "../lib/clock";
import {
    CatchupService,
    DEFAULT_CATCHUP_OPTIONS,
    decideCatchup,
    renderCatchupMessage,
} from "./catchup";
import type { ChatSender, IncidentStore, WorkflowDeps } from "./ports";

const T0 = Date.parse("2026-12-21T17:00:00Z");
const RECORDING_AT = T0;

function incident(overrides: Partial<Incident> = {}): Incident {
    return {
        id: "inc-1",
        title: "Payments API errors",
        service: "payments-api",
        severity: "SEV2",
        meetingUrl: null,
        mode: "replay",
        state: "recording",
        stateDetail: null,
        botId: "bot-1",
        autoCatchup: true,
        analysisMode: "mock",
        createdAt: new Date(T0).toISOString(),
        recordingStartedAt: new Date(RECORDING_AT).toISOString(),
        endedAt: null,
        ...overrides,
    };
}

function person(
    id: string,
    name: string,
    isBot = false,
    stableId: string | null = null,
): Participant {
    return {
        id,
        stableId,
        incidentId: "inc-1",
        name,
        isHost: false,
        isBot,
        joinedAt: new Date(T0).toISOString(),
        leftAt: null,
    };
}

const SITUATION: Situation = {
    incidentId: "inc-1",
    briefing: "Checkout errors on the payments API since 10:02; a rollback is in progress.",
    impact: "35% of checkout requests failing",
    mitigationStatus: "Rollback to 2.13 started",
    openQuestions: [],
    rootCause: {
        status: "suspected",
        statement: "database connection pool exhaustion",
        evidence: ["U4"],
        quote: null,
    },
    updatedAt: new Date(T0).toISOString(),
};

function entry(id: string, kind: TimelineEntry["kind"], summary: string): TimelineEntry {
    const at = new Date(T0).toISOString();
    return {
        id,
        incidentId: "inc-1",
        kind,
        summary,
        hypothesisStatus: null,
        speaker: "Jordan Lee",
        occurredAt: at,
        evidence: ["U1"],
        quote: null,
        supersededBy: null,
        createdAt: at,
        updatedAt: at,
    };
}

/** Just enough of the store for the catch-up service. */
function harness(opts: { context?: boolean; failSend?: boolean } = {}) {
    const scheduler = new VirtualScheduler(T0);
    const state = {
        incident: incident(),
        participants: [] as Participant[],
        situation: opts.context === false ? null : SITUATION,
        timeline:
            opts.context === false
                ? []
                : [
                      entry("T1", "observation", "Checkout error rate rose to 35%"),
                      entry("T2", "mitigation_attempt", "Roll back the last deploy"),
                  ],
        chat: [] as ChatMessage[],
        utterances: [] as Utterance[],
    };
    const sent: string[] = [];
    const chat: ChatSender = {
        async sendToEveryone(text) {
            if (opts.failSend) throw new Error("HTTP 400");
            sent.push(text);
            return { status: "simulated" };
        },
    };
    const store = {
        getIncident: () => state.incident,
        listParticipants: () => state.participants,
        listUtterances: () => state.utterances,
        getSituation: () => state.situation,
        listTimeline: () => state.timeline,
        listActions: () => [],
        addChatMessage: (message: Omit<ChatMessage, "id">) => {
            const saved = { ...message, id: `C${state.chat.length + 1}` };
            state.chat.push(saved);
            return saved;
        },
        addActivity: (item: { message: string }) => ({
            id: 1,
            incidentId: "inc-1",
            level: "error" as const,
            source: "chat" as const,
            message: item.message,
            createdAt: new Date(T0).toISOString(),
        }),
    } as unknown as IncidentStore;
    const deps: WorkflowDeps = {
        store,
        bus: new IncidentBus(),
        runtimes: { get: () => ({ scheduler, llm: null, postmortemLlm: null, chat }) },
    };
    const service = new CatchupService(deps);
    const join = (p: Participant) => {
        state.participants.push(p);
        service.participantJoined("inc-1", p);
    };
    const leave = (id: string) => {
        const p = state.participants.find((x) => x.id === id);
        if (p) p.leftAt = new Date(scheduler.now()).toISOString();
    };
    return { scheduler, state, sent, service, join, leave };
}

describe("decideCatchup", () => {
    const base = {
        incident: incident(),
        participant: person("p1", "Priya Shah"),
        hasContext: true,
        options: DEFAULT_CATCHUP_OPTIONS,
    };

    it("briefs a human who joins after the initial roster when there is context", () => {
        expect(decideCatchup({ ...base, nowMs: RECORDING_AT + 60_000 })).toEqual({
            action: "brief",
        });
    });

    it("skips the initial roster", () => {
        expect(decideCatchup({ ...base, nowMs: RECORDING_AT + 5_000 }).action).toBe("skip");
    });

    it("skips the bot itself", () => {
        const decision = decideCatchup({
            ...base,
            participant: person("b", "Incident Scribe", true),
            nowMs: RECORDING_AT + 60_000,
        });
        expect(decision.action).toBe("skip");
    });

    it("skips when automatic briefings are off or the call is not recording", () => {
        const now = RECORDING_AT + 60_000;
        expect(
            decideCatchup({ ...base, incident: incident({ autoCatchup: false }), nowMs: now })
                .action,
        ).toBe("skip");
        expect(
            decideCatchup({ ...base, incident: incident({ state: "ending" }), nowMs: now }).action,
        ).toBe("skip");
    });

    it("skips someone who was already briefed", () => {
        expect(
            decideCatchup({ ...base, alreadyBriefed: true, nowMs: RECORDING_AT + 60_000 }),
        ).toEqual({ action: "skip", reason: "already briefed before rejoining" });
    });

    it("skips someone who was already in the call earlier, even if never briefed", () => {
        expect(decideCatchup({ ...base, rejoined: true, nowMs: RECORDING_AT + 60_000 })).toEqual({
            action: "skip",
            reason: "rejoined the call",
        });
    });

    it("waits instead of skipping when the join comes before there is enough context", () => {
        expect(decideCatchup({ ...base, hasContext: false, nowMs: RECORDING_AT + 60_000 })).toEqual(
            { action: "wait_for_context" },
        );
    });
});

describe("CatchupService", () => {
    it("sends one grouped briefing for joins that arrive close together", async () => {
        const h = harness();
        await h.scheduler.advanceTo(RECORDING_AT + 60_000);
        h.join(person("p1", "Priya Shah"));
        await h.scheduler.advanceBy(2_000);
        h.join(person("p2", "Sam Rivera"));
        await h.scheduler.advanceBy(10_000);

        expect(h.sent).toHaveLength(1);
        expect(h.sent[0]).toContain("Welcome, Priya Shah and Sam Rivera.");
        expect(h.sent[0]).toContain("visible to everyone");
        expect(h.sent[0]).toContain(
            "Root cause: not confirmed (suspected: database connection pool exhaustion)",
        );
    });

    it("lands within a few seconds of the join", async () => {
        const h = harness();
        await h.scheduler.advanceTo(RECORDING_AT + 60_000);
        h.join(person("p1", "Priya Shah"));
        await h.scheduler.advanceBy(DEFAULT_CATCHUP_OPTIONS.groupWindowMs);
        expect(h.sent).toHaveLength(1);
    });

    it("queues a join during the cooldown and briefs it when the cooldown ends", async () => {
        const h = harness();
        await h.scheduler.advanceTo(RECORDING_AT + 60_000);
        h.join(person("p1", "Priya Shah"));
        await h.scheduler.advanceBy(5_000);
        expect(h.sent).toHaveLength(1);

        h.join(person("p2", "Sam Rivera"));
        await h.scheduler.advanceBy(20_000);
        expect(h.sent).toHaveLength(1); // still cooling down

        await h.scheduler.advanceBy(30_000);
        expect(h.sent).toHaveLength(2);
        expect(h.sent[1]).toContain("Welcome, Sam Rivera.");
    });

    it("waits for context, then briefs once analysis has produced it", async () => {
        const h = harness({ context: false });
        await h.scheduler.advanceTo(RECORDING_AT + 60_000);
        h.join(person("p1", "Priya Shah"));
        await h.scheduler.advanceBy(10_000);
        expect(h.sent).toHaveLength(0);

        h.state.situation = SITUATION;
        h.state.timeline = [
            entry("T1", "observation", "Error rate up"),
            entry("T2", "hypothesis", "Pool exhaustion"),
        ];
        await h.scheduler.advanceBy(DEFAULT_CATCHUP_OPTIONS.contextPollMs);
        expect(h.sent).toHaveLength(1);
    });

    it("does not brief a waiting joiner who has spoken since joining", async () => {
        const h = harness({ context: false });
        await h.scheduler.advanceTo(RECORDING_AT + 60_000);
        const jordan = {
            ...person("p1", "Jordan Lee"),
            joinedAt: new Date(h.scheduler.now()).toISOString(),
        };
        h.join(jordan);
        await h.scheduler.advanceBy(10_000);
        // The joiner is the one who starts the conversation.
        h.state.utterances.push({
            id: "U1",
            incidentId: "inc-1",
            seq: 1,
            participantId: "p1",
            speaker: "Jordan Lee",
            text: "we are seeing checkout errors since ten forty",
            startedAt: new Date(h.scheduler.now()).toISOString(),
            startOffsetSec: 70,
            endOffsetSec: 74,
        });
        h.state.situation = SITUATION;
        h.state.timeline = [
            entry("T1", "observation", "Error rate up"),
            entry("T2", "hypothesis", "Pool exhaustion"),
        ];
        await h.scheduler.advanceBy(DEFAULT_CATCHUP_OPTIONS.contextPollMs * 2);
        expect(h.sent).toHaveLength(0);
    });

    it("drops a waiting join after the wait window if context never arrives", async () => {
        const h = harness({ context: false });
        await h.scheduler.advanceTo(RECORDING_AT + 60_000);
        h.join(person("p1", "Priya Shah"));
        await h.scheduler.advanceBy(DEFAULT_CATCHUP_OPTIONS.contextWaitMs + 10_000);
        expect(h.sent).toHaveLength(0);
        expect(h.scheduler.pending).toBe(0);
    });

    it("re-checks presence and the toggle right before sending", async () => {
        const left = harness();
        await left.scheduler.advanceTo(RECORDING_AT + 60_000);
        left.join(person("p1", "Priya Shah"));
        left.leave("p1");
        await left.scheduler.advanceBy(10_000);
        expect(left.sent).toHaveLength(0);

        const toggled = harness();
        await toggled.scheduler.advanceTo(RECORDING_AT + 60_000);
        toggled.join(person("p1", "Priya Shah"));
        toggled.state.incident = incident({ autoCatchup: false });
        await toggled.scheduler.advanceBy(10_000);
        expect(toggled.sent).toHaveLength(0);
    });

    it("does not brief a signed-in participant again when they rejoin with a new ID", async () => {
        const h = harness();
        await h.scheduler.advanceTo(RECORDING_AT + 60_000);
        h.join(person("p1", "Priya Shah", false, "static-priya"));
        await h.scheduler.advanceBy(5_000);
        expect(h.sent).toHaveLength(1);

        // Meet assigns a new participant ID on rejoin; the static ID stays.
        h.leave("p1");
        await h.scheduler.advanceBy(DEFAULT_CATCHUP_OPTIONS.cooldownMs);
        h.join(person("p7", "Priya Shah", false, "static-priya"));
        await h.scheduler.advanceBy(DEFAULT_CATCHUP_OPTIONS.cooldownMs * 2);
        expect(h.sent).toHaveLength(1);
        expect(h.scheduler.pending).toBe(0);
    });

    it("falls back to the cooldown when a guest without a static ID rejoins", async () => {
        const h = harness();
        await h.scheduler.advanceTo(RECORDING_AT + 60_000);
        h.join(person("g1", "Guest", false, null));
        await h.scheduler.advanceBy(5_000);
        expect(h.sent).toHaveLength(1);

        // Indistinguishable from a new person, so only the cooldown holds it back.
        h.leave("g1");
        h.join(person("g2", "Guest", false, null));
        await h.scheduler.advanceBy(DEFAULT_CATCHUP_OPTIONS.cooldownMs - 10_000);
        expect(h.sent).toHaveLength(1);

        await h.scheduler.advanceBy(10_000);
        expect(h.sent).toHaveLength(2);
        expect(h.sent[1]).toContain("Welcome, Guest.");
    });

    it("records a failed send instead of throwing", async () => {
        const h = harness({ failSend: true });
        const message = await h.service.sendNow("inc-1");
        expect(message.status).toBe("failed");
        expect(message.error).toBe("HTTP 400");
    });
});

describe("renderCatchupMessage", () => {
    it("says unknown when there is no root cause and stays under Meet's limit", () => {
        const text = renderCatchupMessage({
            names: ["Priya Shah"],
            situation: {
                ...SITUATION,
                briefing: "x".repeat(5_000),
                rootCause: { status: "unknown", statement: null, evidence: [], quote: null },
            },
            timeline: [],
            actions: [],
        });
        expect(text).toContain("Root cause: unknown");
        expect(text.length).toBeLessThanOrEqual(3_000);
    });
});
