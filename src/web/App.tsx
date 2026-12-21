import { BrowserRouter, Link, Outlet, Route, Routes } from "react-router";
import { NavBar } from "./components/NavBar";
import { DiagnosticsPage } from "./pages/DiagnosticsPage";
import { IncidentDiagnosticsPage } from "./pages/IncidentDiagnosticsPage";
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
                    <Route path="incidents/:id/diagnostics" element={<IncidentDiagnosticsPage />} />
                    <Route path="diagnostics" element={<DiagnosticsPage />} />
                    <Route path="*" element={<NotFound />} />
                </Route>
            </Routes>
        </BrowserRouter>
    );
}

function AppShell() {
    return (
        <>
            <NavBar />
            <main className="app-main">
                <Outlet />
            </main>
        </>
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
