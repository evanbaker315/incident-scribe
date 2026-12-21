import { useEffect, useState } from "react";
import type { Capabilities } from "../../shared/api";
import { errorMessage, getCapabilities } from "./client";

export interface CapabilitiesState {
    /** null while loading or after an error. */
    capabilities: Capabilities | null;
    error: string | null;
}

/** What this server can do (live capture, model analysis), so the UI can explain what is off and why. */
export function useCapabilities(): CapabilitiesState {
    const [state, setState] = useState<CapabilitiesState>({ capabilities: null, error: null });

    useEffect(() => {
        const controller = new AbortController();
        getCapabilities(controller.signal).then(
            (capabilities) => setState({ capabilities, error: null }),
            (error: unknown) => {
                if (!controller.signal.aborted) {
                    setState({ capabilities: null, error: errorMessage(error) });
                }
            },
        );
        return () => controller.abort();
    }, []);

    return state;
}
