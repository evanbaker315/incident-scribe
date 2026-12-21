import type { StreamEvent } from "../../shared/api";

type Listener = (event: StreamEvent) => void;

/**
 * In-process publish/subscribe for live dashboard updates, keyed by incident.
 *
 * The server publishes a StreamEvent after it has written the change to the
 * database, and the SSE route forwards each event to connected dashboards.
 * Nothing is buffered: a dashboard that connects late, or reconnects, reads
 * the incident snapshot instead.
 */
export class IncidentBus {
    private readonly listeners = new Map<string, Set<Listener>>();

    subscribe(incidentId: string, listener: Listener): () => void {
        let set = this.listeners.get(incidentId);
        if (!set) {
            set = new Set();
            this.listeners.set(incidentId, set);
        }
        set.add(listener);

        return () => {
            set.delete(listener);
            if (set.size === 0) {
                this.listeners.delete(incidentId);
            }
        };
    }

    publish(incidentId: string, event: StreamEvent): void {
        const set = this.listeners.get(incidentId);
        if (!set) {
            return;
        }
        for (const listener of set) {
            try {
                listener(event);
            } catch (error) {
                // One broken dashboard connection must not stop the others.
                console.error("[bus] listener failed", error);
            }
        }
    }
}
