import { describe, expect, it } from "vitest";
import { LifecycleError } from "../src/server/incidents/lifecycle";
import { makeServer, seedIncident } from "./helpers";

const REQUEST = { title: "Checkout errors", meetingUrl: "https://meet.google.com/abc-defg-hij" };

describe("starting a bot", () => {
    it("rejects a second start while the first request is pending and after a bot exists", async () => {
        const server = makeServer();
        server.recall.respond({ status: 507, headers: { "Retry-After": "5" } });
        server.recall.respond({ status: 201, body: { id: "bot_1" } });

        const incident = server.lifecycle.createLiveIncident(REQUEST);
        expect(incident.state).toBe("requesting");
        expect(() => server.lifecycle.start(incident.id)).toThrow(LifecycleError);

        await server.settle();
        expect(server.store.getIncident(incident.id)?.botId).toBe("bot_1");
        expect(() => server.lifecycle.start(incident.id)).toThrow(/already been created/);

        // Exactly one bot request reached Recall, retried once.
        const creates = server.recall.requests.filter((r) => r.url.endsWith("/bot/"));
        expect(creates).toHaveLength(2);
        expect(new Set(creates.map((r) => r.headers["idempotency-key"]))).toEqual(
            new Set([incident.id]),
        );
    });

    it("shows retry progress while Recall has no bot available", async () => {
        const server = makeServer();
        server.recall.respond({ status: 507, headers: { "Retry-After": "30" } });
        const incident = server.lifecycle.createLiveIncident(REQUEST);
        server.recall.respond({ status: 201, body: { id: "bot_1" } });

        // Let the first attempt fail, but do not advance time yet.
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        expect(server.store.getIncident(incident.id)?.stateDetail).toMatch(
            /no bot available.*Retrying in 30 s \(attempt 2 of 10\)/,
        );

        await server.settle();
        const joined = server.store.getIncident(incident.id);
        expect(joined?.state).toBe("joining");
        expect(joined?.botId).toBe("bot_1");
    });

    it("marks the incident failed with Recall's reason when creation is rejected", async () => {
        const server = makeServer();
        server.recall.respond({
            status: 400,
            body: { code: "invalid_meeting_url", detail: "Bad URL" },
        });

        const incident = server.lifecycle.createLiveIncident(REQUEST);
        await server.settle();

        const failed = server.store.getIncident(incident.id);
        expect(failed?.state).toBe("failed");
        expect(failed?.stateDetail).toMatch(/Could not create the bot.*Bad URL/);
    });

    it("refuses to start when live mode is not configured", () => {
        const server = makeServer({ env: {} });
        expect(() => server.lifecycle.createLiveIncident(REQUEST)).toThrow(/RECALL_API_KEY/);
        expect(server.store.listIncidents()).toHaveLength(0);
    });
});

describe("stopping capture", () => {
    it("calls leave_call for the incident's bot", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        server.recall.respond({ status: 200, body: {} });

        const updated = server.lifecycle.stop(incident.id);
        await server.settle();

        expect(updated.stateDetail).toBe("Asked the bot to leave the call");
        expect(server.recall.requests.map((r) => r.url)).toEqual([
            "https://us-west-2.recall.ai/api/v1/bot/bot_1/leave_call/",
        ]);
    });
});

describe("reconciling after a restart", () => {
    it("adopts the bot Recall created for an incident stuck in requesting", async () => {
        const server = makeServer();
        const incident = server.store.createIncident({
            title: "Stuck",
            service: null,
            severity: null,
            meetingUrl: "https://meet.google.com/abc-defg-hij",
            mode: "live",
            autoCatchup: true,
            analysisMode: "none",
        });
        server.store.beginBotRequest(incident.id);
        server.recall.respond({ status: 200, body: { results: [{ id: "bot_found" }] } });

        await server.recover();

        const adopted = server.store.getIncident(incident.id);
        expect(adopted?.botId).toBe("bot_found");
        expect(adopted?.state).toBe("joining");
    });

    it("fails an incident stuck in requesting when Recall has no bot for it", async () => {
        const server = makeServer();
        const incident = server.store.createIncident({
            title: "Stuck",
            service: null,
            severity: null,
            meetingUrl: "https://meet.google.com/abc-defg-hij",
            mode: "live",
            autoCatchup: true,
            analysisMode: "none",
        });
        server.store.beginBotRequest(incident.id);
        server.recall.respond({ status: 200, body: { results: [] } });

        await server.recover();

        expect(server.store.getIncident(incident.id)?.state).toBe("failed");
    });

    it("finishes incidents left in ending or finalizing by the restart", async () => {
        const server = makeServer();
        const ending = seedIncident(server, "bot_1", "Ending");
        const finalizing = seedIncident(server, "bot_2", "Finalizing");
        server.store.updateIncident(ending.id, { state: "ending" });
        server.store.updateIncident(finalizing.id, { state: "finalizing" });

        await server.recover();
        await server.settle();

        // Transcript-only mode, so finalizing completes without a postmortem.
        expect(server.store.getIncident(ending.id)?.state).toBe("completed");
        expect(server.store.getIncident(finalizing.id)?.state).toBe("completed");
    });
});
