import type { Request, Response } from "express";
import type { IncidentBus } from "../lib/bus";

/** Keeps proxies and the browser from closing an idle stream. */
const HEARTBEAT_MS = 15_000;

/**
 * Step 5 of the flow: streams an incident's changes to a dashboard as
 * Server-Sent Events.
 *
 * Each message is an unnamed `data: <StreamEvent JSON>`. Nothing is replayed
 * on connect: the dashboard loads the snapshot once the stream is open, and
 * loads it again after any reconnect, so a missed event heals itself.
 */
export function streamIncident(bus: IncidentBus, incidentId: string, req: Request, res: Response) {
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    // Send headers now: EventSource reports "open" only once they arrive, and
    // the dashboard waits for that before fetching the snapshot.
    res.flushHeaders();
    res.write(": connected\n\n");

    const unsubscribe = bus.subscribe(incidentId, (event) => {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    // Transport keep-alive, not incident logic, so it uses a real timer.
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), HEARTBEAT_MS);

    req.on("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
    });
}
