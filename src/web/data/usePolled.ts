import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "./client";

/**
 * Loads a value now and again every `intervalMs` while the page is open.
 * Diagnostics are read from the server's tables rather than pushed over the
 * incident stream, so a short poll keeps them current during a call.
 *
 * `version` increases on every successful load, so views that fetch details
 * of their own (the event trace) can refresh at the same moments.
 */
export function usePolled<T>(
    load: (signal: AbortSignal) => Promise<T>,
    intervalMs = 5000,
): { data: T | null; error: string | null; version: number; refresh: () => void } {
    const [data, setData] = useState<T | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [version, setVersion] = useState(0);
    const loadRef = useRef(load);
    loadRef.current = load;
    const controller = useRef<AbortController | null>(null);

    const refresh = useCallback(() => {
        controller.current?.abort();
        const current = new AbortController();
        controller.current = current;
        loadRef
            .current(current.signal)
            .then((value) => {
                setData(value);
                setError(null);
                setVersion((v) => v + 1);
            })
            .catch((reason: unknown) => {
                if (!current.signal.aborted) setError(errorMessage(reason));
            });
    }, []);

    useEffect(() => {
        refresh();
        const timer = window.setInterval(() => {
            if (document.visibilityState === "visible") refresh();
        }, intervalMs);
        return () => {
            window.clearInterval(timer);
            controller.current?.abort();
        };
    }, [refresh, intervalMs]);

    return { data, error, version, refresh };
}
