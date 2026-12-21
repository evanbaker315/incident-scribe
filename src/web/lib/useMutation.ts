import { useRef, useState } from "react";
import { errorMessage } from "../data/client";

export interface Mutation<Args extends unknown[], Result> {
    /** Resolves to undefined when the request failed or another one was already running. */
    run: (...args: Args) => Promise<Result | undefined>;
    pending: boolean;
    error: string | null;
}

/**
 * Tracks one button's request: pending state for disabling it, and the error
 * message to show next to it.
 *
 * The ref guard matters for buttons like "Run simulated incident" or "Create":
 * a fast double click lands before React re-renders the button as disabled,
 * and without the guard that would start a second incident or bot.
 */
export function useMutation<Args extends unknown[], Result>(
    action: (...args: Args) => Promise<Result>,
): Mutation<Args, Result> {
    const inFlight = useRef(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function run(...args: Args): Promise<Result | undefined> {
        if (inFlight.current) return undefined;
        inFlight.current = true;
        setPending(true);
        setError(null);
        try {
            return await action(...args);
        } catch (actionError) {
            setError(errorMessage(actionError));
            return undefined;
        } finally {
            inFlight.current = false;
            setPending(false);
        }
    }

    return { run, pending, error };
}
