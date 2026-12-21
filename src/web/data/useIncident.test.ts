import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The reconnect logic of useIncident, run without a browser: React's hooks are
 * replaced by a minimal stand-in that runs the effect once and records state,
 * and EventSource by a fake the test drives.
 */

const react = vi.hoisted(() => ({
    /** Latest value of each useState call, in call order (snapshot, error, stream). */
    values: [] as unknown[],
    cleanup: null as null | (() => void),
}));

vi.mock("react", () => ({
    useState(initial: unknown) {
        const index = react.values.length;
        react.values.push(initial);
        const set = (next: unknown) => {
            react.values[index] =
                typeof next === "function" ? (next as (v: unknown) => unknown)(react.values[index]) : next;
        };
        return [initial, set];
    },
    useEffect(effect: () => (() => void) | void) {
        react.cleanup = effect() ?? null;
    },
}));

const client = vi.hoisted(() => ({ loads: 0 }));

vi.mock("./client", () => ({
    streamUrl: (id: string) => `/api/incidents/${id}/stream`,
    errorMessage: (error: unknown) => String(error),
    getIncident: async () => {
        client.loads++;
        throw new Error("Bad gateway");
    },
}));

class FakeEventSource {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    static instances: FakeEventSource[] = [];

    readyState = FakeEventSource.CONNECTING;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((message: MessageEvent<string>) => void) | null = null;

    constructor(readonly url: string) {
        FakeEventSource.instances.push(this);
    }

    open() {
        this.readyState = FakeEventSource.OPEN;
        this.onopen?.();
    }

    /** What the browser does on an HTTP error such as the proxy's 502: give up for good. */
    failForGood() {
        this.readyState = FakeEventSource.CLOSED;
        this.onerror?.();
    }

    close() {
        this.readyState = FakeEventSource.CLOSED;
    }
}

const { useIncident } = await import("./useIncident");

function stream(): unknown {
    return react.values[2];
}

function latestSource(): FakeEventSource {
    const source = FakeEventSource.instances.at(-1);
    if (!source) throw new Error("no EventSource was opened");
    return source;
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource);
    FakeEventSource.instances = [];
    react.values = [];
    client.loads = 0;
});

afterEach(() => {
    react.cleanup?.();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("useIncident stream", () => {
    it("reopens a stream the browser gave up on, waiting longer after each failure", async () => {
        useIncident("inc1");
        latestSource().open();
        expect(stream()).toBe("open");

        // The server restarts: the proxy answers 502 and EventSource closes.
        latestSource().failForGood();
        expect(stream()).toBe("closed");
        await vi.advanceTimersByTimeAsync(999);
        expect(FakeEventSource.instances).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(FakeEventSource.instances).toHaveLength(2);

        // Still down: the next attempt waits 2 s.
        latestSource().failForGood();
        await vi.advanceTimersByTimeAsync(1_999);
        expect(FakeEventSource.instances).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(FakeEventSource.instances).toHaveLength(3);

        // Back up: live again, and the snapshot is reloaded.
        const loadsBefore = client.loads;
        latestSource().open();
        expect(stream()).toBe("open");
        expect(client.loads).toBe(loadsBefore + 1);

        // A later failure starts again from the shortest delay.
        latestSource().failForGood();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(FakeEventSource.instances).toHaveLength(4);
    });

    it("keeps captions out of the snapshot, one update per frame, dropped on disconnect", async () => {
        vi.stubGlobal("requestAnimationFrame", (flush: () => void) => setTimeout(flush, 16));
        vi.stubGlobal("cancelAnimationFrame", (frame: number) => clearTimeout(frame));
        const captions = () => react.values[3] as { key: string; text: string }[];
        const send = (event: unknown) =>
            latestSource().onmessage?.({ data: JSON.stringify(event) } as MessageEvent<string>);
        const caption = (text: string) => ({
            type: "caption",
            caption: {
                key: "100@4",
                participantId: "100",
                speaker: "Jordan Lee",
                text,
                startOffsetSec: 4,
                at: "2026-12-21T17:00:00.000Z",
            },
        });

        useIncident("inc1");
        latestSource().open();
        send(caption("we"));
        send(caption("we are"));
        send(caption("we are investigating"));
        expect(captions()).toEqual([]);
        await vi.advanceTimersByTimeAsync(16);
        expect(captions().map((c) => c.text)).toEqual(["we are investigating"]);

        // The final line replaces it: the clear is applied at once.
        send({ type: "caption_clear", key: "100@4" });
        expect(captions()).toEqual([]);

        // A dropped stream drops captions too, including one not yet drawn.
        send(caption("rolling"));
        await vi.advanceTimersByTimeAsync(16);
        send(caption("rolling back"));
        latestSource().failForGood();
        await vi.advanceTimersByTimeAsync(16);
        expect(captions()).toEqual([]);
        expect(react.values[0]).toBeNull(); // never part of the snapshot
    });

    it("caps the delay at 10 s and stops retrying once the page is left", async () => {
        useIncident("inc1");
        for (const delay of [1_000, 2_000, 5_000, 10_000, 10_000]) {
            const count = FakeEventSource.instances.length;
            latestSource().failForGood();
            await vi.advanceTimersByTimeAsync(delay - 1);
            expect(FakeEventSource.instances).toHaveLength(count);
            await vi.advanceTimersByTimeAsync(1);
            expect(FakeEventSource.instances).toHaveLength(count + 1);
        }

        latestSource().failForGood();
        react.cleanup?.();
        react.cleanup = null;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(FakeEventSource.instances).toHaveLength(6);
    });

    it("reloads the snapshot once a reconciliation rebuilt the record", async () => {
        useIncident("inc1");
        latestSource().open();
        await vi.advanceTimersByTimeAsync(0);
        const summary = {
            status: "done",
            capturedLive: 3,
            storedTranscript: 4,
            recovered: 1,
            possibleDuplicates: 0,
            rebuilt: true,
            reason: null,
            finishedAt: "2026-03-04T10:05:00.000Z",
        };
        const send = (reconciliation: object) =>
            latestSource().onmessage?.({
                data: JSON.stringify({ type: "reconciliation", reconciliation }),
            } as MessageEvent<string>);

        const loads = client.loads;
        send({ ...summary, rebuilt: false, recovered: 0 });
        expect(client.loads).toBe(loads);
        // Retired action items are not in any event, so the record is reloaded.
        send(summary);
        expect(client.loads).toBe(loads + 1);
    });
});
