import { describe, expect, it } from "vitest";
import { VirtualScheduler } from "./clock";

describe("VirtualScheduler", () => {
    it("does nothing until time is advanced", async () => {
        const scheduler = new VirtualScheduler(1_000);
        const fired: string[] = [];
        scheduler.setTimer(500, () => void fired.push("a"));

        await scheduler.advanceTo(1_499);
        expect(fired).toEqual([]);
        await scheduler.advanceTo(1_500);
        expect(fired).toEqual(["a"]);
    });

    it("fires timers in due order, and in creation order when they tie", async () => {
        const scheduler = new VirtualScheduler(0);
        const fired: string[] = [];
        scheduler.setTimer(300, () => void fired.push("late"));
        scheduler.setTimer(100, () => void fired.push("early-1"));
        scheduler.setTimer(100, () => void fired.push("early-2"));

        await scheduler.advanceTo(1_000);

        expect(fired).toEqual(["early-1", "early-2", "late"]);
        expect(scheduler.now()).toBe(1_000);
    });

    it("reports the timer's due time as now() while it runs", async () => {
        const scheduler = new VirtualScheduler(0);
        let seen = -1;
        scheduler.setTimer(250, () => {
            seen = scheduler.now();
        });

        await scheduler.advanceTo(10_000);

        expect(seen).toBe(250);
    });

    it("fires a timer that was scheduled by another timer inside the window", async () => {
        const scheduler = new VirtualScheduler(0);
        const fired: number[] = [];
        scheduler.setTimer(100, () => {
            fired.push(scheduler.now());
            scheduler.setTimer(100, () => void fired.push(scheduler.now()));
        });

        await scheduler.advanceTo(250);

        expect(fired).toEqual([100, 200]);
    });

    it("waits for an async callback before running the next timer", async () => {
        const scheduler = new VirtualScheduler(0);
        const order: string[] = [];
        scheduler.setTimer(10, async () => {
            await Promise.resolve();
            order.push("first done");
        });
        scheduler.setTimer(20, () => void order.push("second"));

        await scheduler.advanceTo(100);

        expect(order).toEqual(["first done", "second"]);
    });

    it("does not fire a cleared timer", async () => {
        const scheduler = new VirtualScheduler(0);
        let fired = false;
        const handle = scheduler.setTimer(50, () => {
            fired = true;
        });
        scheduler.clearTimer(handle);

        await scheduler.advanceTo(1_000);

        expect(fired).toBe(false);
        expect(scheduler.pending).toBe(0);
    });
});
