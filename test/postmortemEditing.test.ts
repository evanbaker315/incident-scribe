import request from "supertest";
import { describe, expect, it } from "vitest";
import { ApiErrorSchema, type StreamEvent } from "../src/shared/api";
import { PostmortemSchema, type Postmortem } from "../src/shared/domain";
import type { LlmProvider } from "../src/server/llm/provider";
import { makeServer, seedIncident, type TestServer } from "./helpers";

/**
 * Editing the postmortem through the API: PUT saves a person's revision,
 * GET lists every revision, and a model draft never replaces an edit that
 * was saved while the draft was being written.
 */

function completedIncident(server: TestServer) {
    const incident = seedIncident(server, "bot_1");
    return server.store.updateIncident(incident.id, { state: "completed" });
}

async function regenerate(server: TestServer, id: string) {
    return request(server.apiApp).post(`/api/incidents/${id}/postmortem`).send({});
}

async function edit(server: TestServer, id: string, markdown: string, basedOnRevision: number) {
    return request(server.apiApp)
        .put(`/api/incidents/${id}/postmortem`)
        .send({ markdown, basedOnRevision });
}

describe("postmortem editing API", () => {
    it("saves an edit as a new revision, announces it, and lists the history", async () => {
        const server = makeServer();
        const incident = completedIncident(server);
        const saved: Postmortem[] = [];
        server.hooks.add({ postmortemSaved: (_id, postmortem) => saved.push(postmortem) });
        await regenerate(server, incident.id);
        const events: StreamEvent[] = [];
        server.bus.subscribe(incident.id, (e) => events.push(e));

        const response = await edit(server, incident.id, "# Reviewed by the IC", 1);

        expect(response.status).toBe(200);
        const revision = PostmortemSchema.parse(response.body);
        expect(revision).toMatchObject({
            revision: 2,
            markdown: "# Reviewed by the IC",
            source: "edited",
            basedOnRevision: 1,
            editedAt: expect.any(String),
        });
        expect(events).toEqual([{ type: "postmortem", postmortem: response.body }]);
        expect(saved.map((p) => p.source)).toEqual(["generated", "edited"]);

        const history = await request(server.apiApp).get(
            `/api/incidents/${incident.id}/postmortems`,
        );
        expect(history.status).toBe(200);
        expect(
            history.body.map((p: Postmortem) => [p.revision, p.source, p.basedOnRevision]),
        ).toEqual([
            [1, "generated", null],
            [2, "edited", 1],
        ]);
    });

    it("answers 409 when the edit started from a revision that is no longer the latest", async () => {
        const server = makeServer();
        const incident = completedIncident(server);
        await regenerate(server, incident.id);
        await regenerate(server, incident.id); // revision 2 lands while someone edits 1

        const response = await edit(server, incident.id, "# My edit", 1);

        expect(response.status).toBe(409);
        const error = ApiErrorSchema.parse(response.body).error;
        expect(error.code).toBe("stale_revision");
        expect(error.message).toMatch(/Revision 2/);
        expect(server.store.getLatestPostmortem(incident.id)?.source).toBe("generated");
    });

    it("refuses an edit when there is no draft yet, or the incident or body is wrong", async () => {
        const server = makeServer();
        const incident = completedIncident(server);

        expect((await edit(server, incident.id, "# Edit", 1)).status).toBe(409);
        expect((await edit(server, "inc_missing", "# Edit", 1)).status).toBe(404);
        expect((await edit(server, incident.id, "", 1)).status).toBe(400);
        expect(
            (await request(server.apiApp).get("/api/incidents/inc_missing/postmortems")).status,
        ).toBe(404);
    });

    it("accepts a postmortem longer than the API's default body limit", async () => {
        const server = makeServer();
        const incident = completedIncident(server);
        await regenerate(server, incident.id);

        const long = `# Postmortem\n\n${"Detailed timeline notes. ".repeat(6_000)}`;
        expect(long.length).toBeGreaterThan(100_000);
        const response = await edit(server, incident.id, long, 1);

        expect(response.status).toBe(200);
        expect(server.store.getLatestPostmortem(incident.id)?.markdown).toBe(long);
    });

    it("keeps an edit saved while a regenerated draft is still being written", async () => {
        const server = makeServer();
        const incident = completedIncident(server);
        let release!: () => void;
        let hold = false;
        const slowModel: LlmProvider = {
            name: "mock",
            model: "slow-model",
            analyze: async () => ({ timeline: [], actions: [], situation: null }),
            writePostmortemNarrative: async () => {
                if (hold) await new Promise<void>((resolve) => (release = resolve));
                return { summary: "Model summary.", impact: "Model impact." };
            },
            answerQuestion: async () => "",
        };
        server.runtimes.register(incident.id, {
            scheduler: server.scheduler,
            llm: null,
            postmortemLlm: slowModel,
            chat: { sendToEveryone: async () => ({ status: "simulated" }) },
        });
        await regenerate(server, incident.id);

        hold = true;
        const regenerating = regenerate(server, incident.id);
        // Let the request reach the model call, then save an edit meanwhile.
        for (let i = 0; i < 20 && !release; i++) {
            await new Promise((resolve) => setImmediate(resolve));
        }
        expect((await edit(server, incident.id, "# Human edit", 1)).status).toBe(200);
        release();

        const response = await regenerating;
        expect(response.status).toBe(409);
        expect(ApiErrorSchema.parse(response.body).error.code).toBe("conflict");
        expect(server.store.getLatestPostmortem(incident.id)).toMatchObject({
            revision: 2,
            source: "edited",
            markdown: "# Human edit",
        });
    });
});
