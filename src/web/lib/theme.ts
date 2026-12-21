import { useEffect, useState } from "react";

/**
 * The reader's theme choice. "system" follows prefers-color-scheme; the other
 * two pin it. index.html applies the saved value before first paint, and this
 * hook keeps it in sync afterwards. Storage can throw (private windows,
 * blocked site data), so every access is guarded and the page still works.
 */
export type ThemePreference = "system" | "light" | "dark";

const STORAGE_KEY = "incident-scribe:theme";
const ORDER: readonly ThemePreference[] = ["system", "light", "dark"];

export const THEME_LABELS: Record<ThemePreference, string> = {
    system: "System theme",
    light: "Light theme",
    dark: "Dark theme",
};

function readPreference(): ThemePreference {
    try {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (saved === "light" || saved === "dark") return saved;
    } catch {
        // Storage unavailable: fall through to the system preference.
    }
    return "system";
}

function applyPreference(preference: ThemePreference) {
    const root = document.documentElement;
    if (preference === "system") delete root.dataset.theme;
    else root.dataset.theme = preference;
    try {
        if (preference === "system") localStorage.removeItem(STORAGE_KEY);
        else localStorage.setItem(STORAGE_KEY, preference);
    } catch {
        // Not remembered across reloads, but still applied for this visit.
    }
}

export function useTheme(): { preference: ThemePreference; cycle: () => void } {
    const [preference, setPreference] = useState<ThemePreference>(readPreference);

    useEffect(() => applyPreference(preference), [preference]);

    function cycle() {
        setPreference((current) => ORDER[(ORDER.indexOf(current) + 1) % ORDER.length]);
    }

    return { preference, cycle };
}
