import { BrowserRouter, Link, Outlet, Route, Routes } from "react-router";
import { useCapabilities } from "./data/useCapabilities";
import { IncidentListPage } from "./pages/IncidentListPage";
import { IncidentPage } from "./pages/IncidentPage";
import { PostmortemPage } from "./pages/PostmortemPage";

export function App() {
    return (
        <BrowserRouter>
            <Routes>
                <Route element={<AppShell />}>
                    <Route index element={<IncidentListPage />} />
                    <Route path="incidents/:id" element={<IncidentPage />} />
                    <Route path="incidents/:id/postmortem" element={<PostmortemPage />} />
                    <Route path="*" element={<NotFound />} />
                </Route>
            </Routes>
        </BrowserRouter>
    );
}

function AppShell() {
    return (
        <>
            <header className="app-bar">
                <Link to="/" className="app-name">
                    Incident Scribe
                </Link>
                <ServerStatus />
            </header>
            <main className="app-main">
                <Outlet />
            </main>
        </>
    );
}

/** Always visible so nobody has to guess whether the demo is live or model-backed. */
function ServerStatus() {
    const { capabilities, error } = useCapabilities();
    if (error !== null) return <p className="server-status server-status-error">{error}</p>;
    if (capabilities === null) return null;

    const { live, llm } = capabilities;
    return (
        <dl className="server-status">
            <div>
                <dt>Live capture</dt>
                <dd>{live.enabled ? `On${live.region ? ` (${live.region})` : ""}` : "Off"}</dd>
            </div>
            <div>
                <dt>Analysis</dt>
                <dd>{llm.mode === "anthropic" ? (llm.model ?? "Anthropic") : "Transcript only"}</dd>
            </div>
        </dl>
    );
}

function NotFound() {
    return (
        <section className="page-message">
            <h1>Page not found</h1>
            <p>
                <Link to="/">Back to incidents</Link>
            </p>
        </section>
    );
}
