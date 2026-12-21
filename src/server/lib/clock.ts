/**
 * Time, as the rest of the server sees it.
 *
 * Every rule that depends on time (batching transcript before analysis, the
 * catch-up cooldown, waiting for a call to settle) reads the clock and sets
 * timers through a Scheduler instead of calling Date.now() and setTimeout()
 * directly.
 *
 * Why: replay mode feeds recorded events through the same code as a live
 * meeting, but much faster. If those rules used wall-clock time, a
 * five-minute incident replayed in 40 seconds would behave differently from
 * the real thing, and differently again on a slower machine. With a
 * VirtualScheduler driven by the recorded timestamps, replay produces the
 * same result every time.
 */

export type TimerCallback = () => void | Promise<void>;

export interface TimerHandle {
    readonly id: number;
}

export interface Scheduler {
    /** Current time in milliseconds since the Unix epoch. */
    now(): number;
    /** Run `callback` once, `delayMs` from now. */
    setTimer(delayMs: number, callback: TimerCallback): TimerHandle;
    clearTimer(handle: TimerHandle): void;
}

/** Wall-clock time and real timers. Used for live incidents. */
export class RealScheduler implements Scheduler {
    private nextId = 1;
    private readonly timers = new Map<number, NodeJS.Timeout>();

    constructor(private readonly onError: (error: unknown) => void = defaultOnError) {}

    now(): number {
        return Date.now();
    }

    setTimer(delayMs: number, callback: TimerCallback): TimerHandle {
        const id = this.nextId++;
        const timeout = setTimeout(() => {
            this.timers.delete(id);
            // A timer callback has no caller to report to, so a failure here must
            // be caught or it would crash the process.
            Promise.resolve().then(callback).catch(this.onError);
        }, delayMs);
        this.timers.set(id, timeout);
        return { id };
    }

    clearTimer(handle: TimerHandle): void {
        const timeout = this.timers.get(handle.id);
        if (timeout) {
            clearTimeout(timeout);
            this.timers.delete(handle.id);
        }
    }
}

interface VirtualTimer {
    id: number;
    dueAt: number;
    callback: TimerCallback;
}

/**
 * Simulated time. Nothing happens until the owner calls advanceTo(), which
 * runs every timer that has come due, in order, waiting for each to finish.
 * Used by replay and by tests.
 */
export class VirtualScheduler implements Scheduler {
    private current: number;
    private nextId = 1;
    private timers: VirtualTimer[] = [];

    constructor(startMs: number) {
        this.current = startMs;
    }

    now(): number {
        return this.current;
    }

    setTimer(delayMs: number, callback: TimerCallback): TimerHandle {
        const id = this.nextId++;
        this.timers.push({ id, dueAt: this.current + Math.max(0, delayMs), callback });
        return { id };
    }

    clearTimer(handle: TimerHandle): void {
        this.timers = this.timers.filter((timer) => timer.id !== handle.id);
    }

    /** Number of timers that have not fired yet. */
    get pending(): number {
        return this.timers.length;
    }

    /**
     * Move time forward to `targetMs`, firing due timers on the way. A timer
     * that schedules another timer inside the window gets that one fired too.
     */
    async advanceTo(targetMs: number): Promise<void> {
        for (;;) {
            const next = this.nextDue(targetMs);
            if (!next) {
                break;
            }
            this.timers = this.timers.filter((timer) => timer.id !== next.id);
            this.current = Math.max(this.current, next.dueAt);
            await next.callback();
        }
        this.current = Math.max(this.current, targetMs);
    }

    async advanceBy(deltaMs: number): Promise<void> {
        await this.advanceTo(this.current + deltaMs);
    }

    /** Fire every remaining timer, however far in the future. */
    async runAll(maxSteps = 10_000): Promise<void> {
        for (let step = 0; step < maxSteps && this.timers.length > 0; step++) {
            const latest = Math.max(...this.timers.map((timer) => timer.dueAt));
            await this.advanceTo(latest);
        }
    }

    // Earliest due timer; ties resolve in the order the timers were set.
    private nextDue(targetMs: number): VirtualTimer | undefined {
        let next: VirtualTimer | undefined;
        for (const timer of this.timers) {
            if (timer.dueAt > targetMs) {
                continue;
            }
            if (
                !next ||
                timer.dueAt < next.dueAt ||
                (timer.dueAt === next.dueAt && timer.id < next.id)
            ) {
                next = timer;
            }
        }
        return next;
    }
}

function defaultOnError(error: unknown): void {
    console.error("[scheduler] timer callback failed", error);
}

/** ISO 8601 string for a scheduler's current time. */
export function isoNow(scheduler: Pick<Scheduler, "now">): string {
    return new Date(scheduler.now()).toISOString();
}
