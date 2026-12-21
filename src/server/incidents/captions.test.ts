import { describe, expect, it } from "vitest";
import type { StreamEvent } from "../../shared/api";
import type { Incident } from "../../shared/domain";
import { IncidentBus } from "../lib/bus";
import { VirtualScheduler } from "../lib/clock";
import { CaptionService, type CaptionInput, DEFAULT_CAPTION_OPTIONS } from "./captions";

const T0 = Date.parse("2026-12-21T17:00:00Z");

function harness() {
    const scheduler = new VirtualScheduler(T0);
    const bus = new IncidentBus();
    const events: StreamEvent[] = [];
    bus.subscribe("inc-1", (event) => events.push(event));
    const state = { incident: { id: "inc-1", state: "recording" } as Incident };
    const captions = new CaptionService({
        store: { getIncident: () => state.incident },
        bus,
        runtimes: { get: () => ({ scheduler, llm: null, postmortemLlm: null, chat: null! }) },
    });
    /** What a dashboard following these events would show, keyed by caption key. */
    const onScreen = () => {
        const shown = new Map<string, string>();
        for (const event of events) {
            if (event.type === "caption") shown.set(event.caption.key, event.caption.text);
            if (event.type === "caption_clear") shown.delete(event.key);
        }
        return Object.fromEntries(shown);
    };
    return { scheduler, captions, events, onScreen, state };
}

function said(
    text: string,
    startOffsetSec: number | null,
    endOffsetSec: number | null,
    who = { id: "100", name: "Jordan Lee" },
): CaptionInput {
    return { participant: who, text, startOffsetSec, endOffsetSec };
}

const SAM = { id: "200", name: "Sam Okafor" };

describe("CaptionService", () => {
    it("shows partials as one caption per utterance and clears it when the final arrives", () => {
        const h = harness();
        h.captions.partial("inc-1", said("the data", 10, 10.6));
        h.captions.partial("inc-1", said("the database pool", 10, 11.2));
        expect(h.onScreen()).toEqual({ "100@10": "the database pool" });

        h.captions.finalized("inc-1", said("the database pool is exhausted", 10, 12));
        expect(h.onScreen()).toEqual({});
    });

    it("ignores a late partial that arrives after its final", () => {
        const h = harness();
        h.captions.partial("inc-1", said("the database", 10, 10.6));
        h.captions.finalized("inc-1", said("the database pool is exhausted", 10, 12));
        h.captions.partial("inc-1", said("the database pool", 10, 11.2));
        expect(h.onScreen()).toEqual({});
        expect(h.events.filter((e) => e.type === "caption")).toHaveLength(1);
    });

    it("keeps the next utterance when it starts exactly where the last final ended", () => {
        // Final first, then the next utterance's partial.
        const a = harness();
        a.captions.finalized("inc-1", said("the pool is exhausted", 10, 12));
        a.captions.partial("inc-1", said("rolling back", 12, 12.8));
        expect(a.onScreen()).toEqual({ "100@12": "rolling back" });

        // The next utterance's partial first, then the late final before it.
        const b = harness();
        b.captions.partial("inc-1", said("rolling back", 12, 12.8));
        b.captions.finalized("inc-1", said("the pool is exhausted", 10, 12));
        expect(b.onScreen()).toEqual({ "100@12": "rolling back" });
    });

    it("never lets an earlier final clear a newer caption", () => {
        const h = harness();
        h.captions.partial("inc-1", said("the pool is", 10, 11));
        // The speaker moves on before the first utterance is finalized.
        h.captions.partial("inc-1", said("we should roll", 14, 14.9));
        h.captions.finalized("inc-1", said("the pool is exhausted", 10, 12));
        expect(h.onScreen()).toEqual({ "100@14": "we should roll" });
    });

    it("never lets a late partial for an older utterance replace a newer one", () => {
        const h = harness();
        h.captions.partial("inc-1", said("we should roll", 14, 14.9));
        h.captions.partial("inc-1", said("the pool is exhausted", 10, 12));
        expect(h.onScreen()).toEqual({ "100@14": "we should roll" });
    });

    it("keeps each speaker's caption separate", () => {
        const h = harness();
        h.captions.partial("inc-1", said("the pool", 10, 10.6));
        h.captions.partial("inc-1", said("i see it too", 10.5, 11.5, SAM));
        h.captions.finalized("inc-1", said("the pool is exhausted", 10, 12));
        expect(h.onScreen()).toEqual({ "200@10.5": "i see it too" });
    });

    it("expires a caption 8 seconds after its last update", async () => {
        const h = harness();
        h.captions.partial("inc-1", said("the pool", 10, 10.6));
        await h.scheduler.advanceBy(5_000);
        h.captions.partial("inc-1", said("the pool is", 10, 11));
        await h.scheduler.advanceBy(DEFAULT_CAPTION_OPTIONS.ttlMs - 1);
        expect(h.onScreen()).toEqual({ "100@10": "the pool is" });

        await h.scheduler.advanceBy(1);
        expect(h.onScreen()).toEqual({});
        expect(h.events.at(-1)).toEqual({ type: "caption_clear", key: "100@10" });
        expect(h.scheduler.pending).toBe(0);
    });

    it("falls back to arrival order when Recall sends no word offsets", async () => {
        const h = harness();
        h.captions.partial("inc-1", said("the pool", null, null));
        await h.scheduler.advanceBy(400);
        h.captions.partial("inc-1", said("the pool is", null, null));
        expect(h.onScreen()).toEqual({ [`100@arrival:${T0}`]: "the pool is" });

        h.captions.finalized("inc-1", said("the pool is exhausted", null, null));
        expect(h.onScreen()).toEqual({});

        // A partial after the final is the next utterance, not a stale one.
        await h.scheduler.advanceBy(400);
        h.captions.partial("inc-1", said("rolling", null, null));
        expect(h.onScreen()).toEqual({ [`100@arrival:${T0 + 800}`]: "rolling" });
    });

    it("clears every caption when capture ends and ignores partials after that", () => {
        const h = harness();
        h.captions.partial("inc-1", said("the pool", 10, 10.6));
        h.captions.partial("inc-1", said("i see it", 10.5, 11, SAM));

        h.state.incident = { ...h.state.incident, state: "ending" };
        h.captions.stateChanged("inc-1", h.state.incident);
        expect(h.onScreen()).toEqual({});
        expect(h.scheduler.pending).toBe(0);

        h.captions.partial("inc-1", said("one more", 20, 20.5));
        expect(h.onScreen()).toEqual({});
    });
});
