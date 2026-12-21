import { useEffect, useState } from "react";
import { StreamEventSchema, type IncidentSnapshot, type StreamEvent } from "../../shared/api";
import { applyStreamEvent } from "./applyStreamEvent";
import { errorMessage, getIncident, streamUrl } from "./client";

export type StreamStatus = "connecting" | "open" | "reconnecting" | "closed";

export interface IncidentState {
    snapshot: IncidentSnapshot | null;
    /** Set when the snapshot could not be loaded. */
    error: string | null;
    stream: StreamStatus;
}

/**
 * Loads an incident and keeps it current from the Server-Sent Events stream.
 *
 * The snapshot is fetched every time the stream (re)opens rather than once up
 * front. Events missed while disconnected are never replayed by the server, so
 * a fresh snapshot after each reconnect is the only way to be sure nothing was
 * dropped.
 *
 * The stream is the only way updates reach the page. Mutation responses (stop,
 * PATCH, ...) are deliberately not merged: a response can arrive after a newer
 * stream event for the same incident and would roll the screen back.
 */
export function useIncident(id: string): IncidentState {
    const [snapshot, setSnapshot] = useState<IncidentSnapshot | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [stream, setStream] = useState<StreamStatus>("connecting");

    useEffect(() => {
        setSnapshot(null);
        setError(null);
        setStream("connecting");

        const controller = new AbortController();
        const source = new EventSource(streamUrl(id));

        // While a snapshot request is in flight, events are buffered and then
        // replayed on top of the response. Without this, a change that happens
        // after the server built the snapshot but before the response arrives
        // would be lost. Replaying an event the snapshot already includes is
        // safe because events are full values merged by ID.
        let buffered: StreamEvent[] | null = null;
        let latestLoad = 0;

        async function loadSnapshot() {
            const load = ++latestLoad;
            buffered = [];
            try {
                const fresh = await getIncident(id, controller.signal);
                if (load !== latestLoad) return;
                const pending = buffered ?? [];
                buffered = null;
                setSnapshot(pending.reduce(applyStreamEvent, fresh));
                setError(null);
            } catch (loadError) {
                if (controller.signal.aborted || load !== latestLoad) return;
                buffered = null;
                setError(errorMessage(loadError));
            }
        }

        source.onopen = () => {
            setStream("open");
            void loadSnapshot();
        };

        source.onerror = () => {
            // EventSource reconnects on its own after network errors. It gives
            // up (CLOSED) on an HTTP error such as a 404; fetching the snapshot
            // then surfaces the server's error message.
            if (source.readyState === EventSource.CLOSED) {
                setStream("closed");
                void loadSnapshot();
            } else {
                setStream("reconnecting");
            }
        };

        source.onmessage = (message: MessageEvent<string>) => {
            const event = parseStreamEvent(message.data);
            if (event === null) return;
            if (buffered !== null) {
                buffered.push(event);
            } else {
                setSnapshot((current) => current && applyStreamEvent(current, event));
            }
        };

        return () => {
            controller.abort();
            source.close();
        };
    }, [id]);

    return { snapshot, error, stream };
}

/** One malformed event should not take down the workspace, so it is logged and skipped. */
function parseStreamEvent(data: string): StreamEvent | null {
    try {
        const parsed = StreamEventSchema.safeParse(JSON.parse(data));
        if (parsed.success) return parsed.data;
        console.warn("Ignoring stream event that does not match the contract", parsed.error);
    } catch {
        console.warn("Ignoring stream event that is not JSON", data);
    }
    return null;
}
