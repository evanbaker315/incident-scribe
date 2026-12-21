import { useEffect, useState } from "react";
import {
    StreamEventSchema,
    type Caption,
    type IncidentSnapshot,
    type StreamEvent,
} from "../../shared/api";
import type { IncidentState as CaptureState } from "../../shared/domain";
import { applyStreamEvent } from "./applyStreamEvent";
import { CaptionFrames, isCaptionEvent } from "./captionFrames";
import { errorMessage, getIncident, streamUrl } from "./client";

export type StreamStatus = "connecting" | "open" | "reconnecting" | "closed";

/** Waits before reopening a stream the browser gave up on, by consecutive failure. */
const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000];

export interface IncidentState {
    snapshot: IncidentSnapshot | null;
    /** Set when the snapshot could not be loaded. */
    error: string | null;
    stream: StreamStatus;
    /** Live captions: in-progress speech, never part of the snapshot. */
    captions: Caption[];
}

/** Once the call is over nobody is speaking, so no caption can still be current. */
const CAPTURE_OVER: readonly CaptureState[] = ["ending", "finalizing", "completed", "failed"];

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
 *
 * Live captions arrive on the same stream but are kept apart from the
 * snapshot. They are dropped when the stream disconnects (a caption may have
 * been finalized or cleared while we were away, and the snapshot cannot say),
 * when capture ends, and when the page moves to another incident.
 */
export function useIncident(id: string): IncidentState {
    const [snapshot, setSnapshot] = useState<IncidentSnapshot | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [stream, setStream] = useState<StreamStatus>("connecting");
    const [captions, setCaptions] = useState<Caption[]>([]);

    useEffect(() => {
        setSnapshot(null);
        setError(null);
        setStream("connecting");
        setCaptions([]);
        const captionFrames = new CaptionFrames(setCaptions);

        const controller = new AbortController();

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

        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        let failures = 0;

        function connect(): EventSource {
            const next = new EventSource(streamUrl(id));

            next.onopen = () => {
                failures = 0;
                setStream("open");
                void loadSnapshot();
            };

            next.onerror = () => {
                captionFrames.clear();
                // EventSource reconnects on its own after network errors.
                if (next.readyState !== EventSource.CLOSED) {
                    setStream("reconnecting");
                    return;
                }
                // It gives up for good on an HTTP error, and Vite's proxy
                // answers 502 while the server restarts, so open a new one
                // after a growing delay. Fetching the snapshot surfaces the
                // server's error message, such as a 404 for a deleted incident.
                setStream("closed");
                void loadSnapshot();
                const delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)];
                failures++;
                retryTimer = setTimeout(() => {
                    source = connect();
                }, delay);
            };

            next.onmessage = (message: MessageEvent<string>) => {
                const event = parseStreamEvent(message.data);
                if (event === null) return;
                if (isCaptionEvent(event)) {
                    captionFrames.apply(event);
                    return;
                }
                if (event.type === "incident" && CAPTURE_OVER.includes(event.incident.state)) {
                    captionFrames.clear();
                }
                if (buffered !== null) {
                    buffered.push(event);
                } else {
                    setSnapshot((current) => current && applyStreamEvent(current, event));
                }
                // A rebuild after transcript recovery retires the old action
                // items, and events only carry rows that still exist, so
                // reload the whole record once instead of merging.
                if (event.type === "reconciliation" && event.reconciliation.rebuilt) {
                    void loadSnapshot();
                }
            };

            return next;
        }

        let source = connect();

        return () => {
            controller.abort();
            clearTimeout(retryTimer);
            source.close();
            captionFrames.clear();
        };
    }, [id]);

    const captureOver = snapshot !== null && CAPTURE_OVER.includes(snapshot.incident.state);
    return { snapshot, error, stream, captions: captureOver ? [] : captions };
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
