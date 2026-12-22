import { randomUUID } from "node:crypto";
import type { Incident } from "../../shared/domain";
import type { Ingest } from "../incidents/ingest";
import type { ChatSender } from "../incidents/ports";
import type { Runtimes } from "../incidents/runtime";
import { VirtualScheduler } from "../lib/clock";
import { createMockProvider } from "../llm";
import { normalizeRecallEvent } from "../recall/normalize";
import type { SqliteIncidentStore } from "../store/incidentStore";
import { buildScenario } from "./scenario";
import { SCRIPTED_ANALYSIS } from "./scriptedAnalysis";

/**
 * Runs the simulated incident.
 *
 * It creates a normal incident marked `replay`, gives it its own runtime (a
 * virtual clock, the deterministic mock model, and a chat sender that only
 * records), then feeds the scenario's Recall-shaped payloads through
 * normalizeRecallEvent() and Ingest, the same path a verified live webhook
 * takes after the webhook inbox. The inbox itself is skipped: no signature
 * check, no stored pending row, no per-bot queue (events are applied in
 * order) and no bot-to-incident matching (the incident is known). Those have
 * their own tests.
 *
 * Time: before each event, the virtual clock is moved to that event's
 * simulated time, firing any batching, catch-up or finalizer timers that came
 * due on the way. The wall-clock pauses between events only pace what you see
 * on screen, so the outcome is the same at any speed.
 */

/** A chat sender that sends nothing. Messages are recorded with status "simulated". */
const simulatedChat: ChatSender = {
    async sendToEveryone() {
        return { status: "simulated" };
    },
};

export interface ReplayDeps {
    store: SqliteIncidentStore;
    runtimes: Runtimes;
    ingest: Ingest;
}

export class ReplayRunner {
    constructor(private readonly deps: ReplayDeps) {}

    /** Creates the incident and starts playback in the background. Resolves once the incident exists. */
    start(speed: number): Incident {
        const incident = this.prepare();
        void this.play(incident.id, speed).catch((error: unknown) => {
            console.error("[replay] playback failed", error);
        });
        return incident;
    }

    /** Runs the whole simulation without wall-clock pauses. Used by tests. */
    async runToCompletion(): Promise<Incident> {
        const incident = this.prepare();
        await this.play(incident.id, Infinity);
        return this.deps.store.getIncident(incident.id) ?? incident;
    }

    private prepare(): Incident {
        const { store, runtimes } = this.deps;
        const id = `sim-${randomUUID().slice(0, 8)}`;
        const mock = createMockProvider(SCRIPTED_ANALYSIS);
        const scheduler = new VirtualScheduler(Date.now());

        // Register first: the store stamps records with the incident's clock.
        runtimes.register(id, { scheduler, llm: mock, postmortemLlm: mock, chat: simulatedChat });
        store.createIncident({
            id,
            title: "Payments API elevated errors",
            service: "payments-api",
            severity: "SEV2",
            meetingUrl: null,
            mode: "replay",
            autoCatchup: true,
            analysisMode: "mock",
        });
        return store.setBotId(id, `${id}-bot`);
    }

    private async play(incidentId: string, speed: number): Promise<void> {
        const { store, runtimes, ingest } = this.deps;
        const scheduler = runtimes.get(incidentId).scheduler as VirtualScheduler;
        const startMs = scheduler.now();
        const events = buildScenario(`${incidentId}-bot`, startMs);

        let previousSec = 0;
        for (const [index, event] of events.entries()) {
            await pause(((event.atSec - previousSec) * 1000) / speed);
            previousSec = event.atSec;
            await scheduler.advanceTo(startMs + event.atSec * 1000);
            ingest.apply(incidentId, normalizeRecallEvent(event.payload), `${incidentId}-${index}`);
        }

        // After the call ends, keep simulated time moving so the finalizer can
        // wait for the last analysis and write the postmortem.
        for (let step = 0; step < 300; step++) {
            const state = store.getIncident(incidentId)?.state;
            if (state === "completed" || state === "failed") break;
            await pause(1000 / speed);
            await scheduler.advanceBy(1000);
        }
    }
}

function pause(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms <= 0) return new Promise((resolve) => setImmediate(resolve));
    return new Promise((resolve) => setTimeout(resolve, ms));
}
