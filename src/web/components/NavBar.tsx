import { Link, NavLink } from "react-router";
import { useCapabilities } from "../data/useCapabilities";
import { THEME_LABELS, useTheme, type ThemePreference } from "../lib/theme";
import { BrandMark, Icon, type IconName } from "./Icon";

const THEME_ICONS: Record<ThemePreference, IconName> = {
    system: "monitor",
    light: "sun",
    dark: "moon",
};

export function NavBar() {
    return (
        <header className="nav-wrap">
            <nav className="nav" aria-label="Main">
                <Link to="/" className="brand">
                    <BrandMark />
                    <span>Incident Scribe</span>
                </Link>
                <NavLink to="/diagnostics" className="nav-link">
                    <Icon name="pulse" />
                    Diagnostics
                </NavLink>
                <ServerStatus />
                <ThemeToggle />
            </nav>
        </header>
    );
}

/** Always visible so nobody has to guess whether the demo is live or model-backed. */
function ServerStatus() {
    const { capabilities, error } = useCapabilities();
    if (error !== null) {
        return (
            <p className="nav-status">
                <span className="chip chip-off">
                    <span className="chip-dot dot-danger" aria-hidden="true" />
                    {error}
                </span>
            </p>
        );
    }
    if (capabilities === null) return <p className="nav-status" />;

    const { live, llm } = capabilities;
    return (
        <ul className="nav-status" aria-label="Server status">
            <li className="chip" title={live.enabled ? undefined : (live.reason ?? undefined)}>
                <span
                    className={`chip-dot ${live.enabled ? "dot-success" : "dot-off"}`}
                    aria-hidden="true"
                />
                {live.enabled ? (
                    <>
                        Live capture
                        {live.region && <span className="chip-detail"> · {live.region}</span>}
                    </>
                ) : (
                    <>
                        Live capture off
                        {live.reason && <span className="chip-detail"> · {live.reason}</span>}
                    </>
                )}
            </li>
            <li
                className="chip"
                title={llm.mode === "anthropic" ? undefined : (llm.reason ?? undefined)}
            >
                <span
                    className={`chip-dot ${llm.mode === "anthropic" ? "dot-success" : "dot-off"}`}
                    aria-hidden="true"
                />
                {llm.mode === "anthropic" ? (
                    <>
                        Analysis
                        <span className="chip-detail chip-mono"> · {llm.model ?? "Anthropic"}</span>
                    </>
                ) : (
                    <>
                        Transcript only
                        {llm.reason && <span className="chip-detail"> · {llm.reason}</span>}
                    </>
                )}
            </li>
        </ul>
    );
}

function ThemeToggle() {
    const { preference, cycle } = useTheme();
    return (
        <button
            type="button"
            className="theme-toggle"
            onClick={cycle}
            data-theme-preference={preference}
            aria-label={`${THEME_LABELS[preference]}. Change theme`}
            title={`${THEME_LABELS[preference]} (click to change)`}
        >
            <Icon name={THEME_ICONS[preference]} size={18} />
        </button>
    );
}
