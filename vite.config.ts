import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development Vite serves the dashboard and forwards API calls to the local
// app listener. The Recall webhook listener runs on a different port and is
// deliberately not proxied here: it is the only part of the app that a tunnel
// should ever expose.
const appPort = process.env.APP_PORT ?? "4001";

export default defineConfig({
    root: "src/web",
    plugins: [react()],
    server: {
        port: 5173,
        proxy: {
            "/api": `http://127.0.0.1:${appPort}`,
        },
    },
    build: {
        outDir: "../../dist/web",
        emptyOutDir: true,
    },
});
