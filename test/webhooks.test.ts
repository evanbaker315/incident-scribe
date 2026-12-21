import request from "supertest";
import { describe, expect, it } from "vitest";
import {
    ALEX,
    NOW_MS,
    postWebhook,
    SAM,
    SECRET,
    seedIncident,
    signedHeaders,
    statusEvent,
    transcriptEvent,
    makeServer,
    participantEvent,
    webhookId,
} from "./helpers";

const OTHER_SECRET = `whsec_${Buffer.from("not-the-workspace-secret-at-all!").toString("base64")}`;

function countRows(server: ReturnType<typeof makeServer>, table: string): number {
    return (server.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

describe("webhook verification", () => {
    it("rejects a bad signature with 401 and stores nothing", async () => {
        const server = makeServer();
        seedIncident(server, "bot_1");

        const response = await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", text: "error rate is at thirty five percent" }),
            { secret: OTHER_SECRET },
        );
        await server.settle();

        expect(response.status).toBe(401);
        expect(countRows(server, "webhook_events")).toBe(0);
        expect(countRows(server, "utterances")).toBe(0);

        // The rejection is visible to developers, without leaking the secret.
        const activity = server.db.prepare("SELECT incident_id, message FROM activity").all() as {
            incident_id: string | null;
            message: string;
        }[];
        expect(activity).toHaveLength(1);
        expect(activity[0]?.incident_id).toBeNull();
        expect(activity[0]?.message).toMatch(/No signature matched/);
        expect(activity[0]?.message).not.toContain(SECRET.slice(6));
    });

    it("rejects missing signature headers with 401", async () => {
        const server = makeServer();
        const response = await request(server.webhookApp)
            .post("/webhooks/recall/status")
            .set("content-type", "application/json")
            .send(JSON.stringify(statusEvent({ botId: "bot_1", code: "joining_call", atSec: 1 })));

        expect(response.status).toBe(401);
        expect(countRows(server, "webhook_events")).toBe(0);
    });

    it("rejects a stale timestamp with 401, even when correctly signed", async () => {
        const server = makeServer();
        const response = await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "joining_call", atSec: 1 }),
            { timestampS: NOW_MS / 1000 - 10 * 60 },
        );

        expect(response.status).toBe(401);
        expect(countRows(server, "webhook_events")).toBe(0);
    });

    it("rejects everything when no secret is configured", async () => {
        const server = makeServer({ env: {} });
        const response = await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "joining_call", atSec: 1 }),
        );
        expect(response.status).toBe(401);
        expect(countRows(server, "webhook_events")).toBe(0);
    });
});

describe("webhook ingestion", () => {
    it("stores one utterance when Recall delivers the same webhook-id twice", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        const payload = transcriptEvent({ botId: "bot_1", text: "we rolled back the deploy" });
        const id = webhookId();

        const first = await postWebhook(server, "realtime", payload, { id });
        const second = await postWebhook(server, "realtime", payload, { id });
        await server.settle();

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(server.store.listUtterances(incident.id)).toHaveLength(1);
        expect(countRows(server, "webhook_events")).toBe(1);
    });

    it("assigns U1, U2... in arrival order", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");

        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", text: "first thing" }),
        );
        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", speaker: SAM, text: "second thing" }),
        );
        await server.settle();

        const utterances = server.store.listUtterances(incident.id);
        expect(utterances.map((u) => [u.id, u.speaker, u.text])).toEqual([
            ["U1", "Alex Rivera", "first thing"],
            ["U2", "Sam Okafor", "second thing"],
        ]);
        expect(utterances[0]?.startedAt).toBe(new Date(NOW_MS + 10_000).toISOString());
    });

    it("processes an event left pending by a crash exactly once on startup", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        // Stored and acknowledged, but the process died before handling it.
        const body = JSON.stringify(transcriptEvent({ botId: "bot_1", text: "pool is exhausted" }));
        server.webhookEvents.insertPending({
            webhookId: "msg_left_pending",
            route: "realtime",
            eventType: "transcript.data",
            botId: "bot_1",
            body,
            receivedAt: new Date(NOW_MS).toISOString(),
        });

        await server.recover();
        await server.recover(); // a second restart must not apply it again

        expect(server.store.listUtterances(incident.id)).toHaveLength(1);
        expect(server.webhookEvents.get("msg_left_pending")?.status).toBe("processed");
        expect(server.webhookEvents.get("msg_left_pending")?.incidentId).toBe(incident.id);
    });

    it("never stores or analyzes partial transcripts, but does finalized ones", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        const added: string[] = [];
        server.hooks.add({ utteranceAdded: (_id, utterance) => added.push(utterance.text) });

        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", text: "the database", final: false }),
        );
        await server.settle();
        expect(server.store.listUtterances(incident.id)).toHaveLength(0);
        expect(added).toEqual([]);

        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", text: "the database pool is exhausted" }),
        );
        await server.settle();
        expect(server.store.listUtterances(incident.id).map((u) => u.text)).toEqual([
            "the database pool is exhausted",
        ]);
        expect(added).toEqual(["the database pool is exhausted"]);
    });

    it("tracks participants and only reports human joins to the workflow", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        const joined: string[] = [];
        server.hooks.add({ participantJoined: (_id, p) => joined.push(p.name) });

        const otherBot = { id: 300, name: "Incident Scribe" };
        for (const participant of [ALEX, otherBot, SAM]) {
            await postWebhook(
                server,
                "realtime",
                participantEvent({ botId: "bot_1", action: "join", participant }),
            );
        }
        await postWebhook(
            server,
            "realtime",
            participantEvent({ botId: "bot_1", action: "leave", participant: SAM, offsetSec: 60 }),
        );
        await server.settle();

        expect(joined).toEqual(["Alex Rivera", "Sam Okafor"]);
        const participants = server.store.listParticipants(incident.id);
        expect(participants.find((p) => p.id === "300")?.isBot).toBe(true);
        expect(participants.find((p) => p.id === "200")?.leftAt).not.toBeNull();
    });
});

describe("rejoins", () => {
    it("gives the workflow Meet's static ID, which stays the same when someone rejoins", async () => {
        const server = makeServer();
        seedIncident(server, "bot_1");
        const joined: [string, string | null | undefined][] = [];
        server.hooks.add({ participantJoined: (_id, p) => joined.push([p.id, p.stableId]) });

        const first = { id: 400, name: "Priya Shah", staticId: "static-priya" };
        const rejoined = { ...first, id: 401 };
        await postWebhook(
            server,
            "realtime",
            participantEvent({ botId: "bot_1", action: "join", participant: first }),
        );
        await postWebhook(
            server,
            "realtime",
            participantEvent({ botId: "bot_1", action: "leave", participant: first }),
        );
        await postWebhook(
            server,
            "realtime",
            participantEvent({ botId: "bot_1", action: "join", participant: rejoined }),
        );
        await postWebhook(
            server,
            "realtime",
            participantEvent({ botId: "bot_1", action: "join", participant: SAM }),
        );
        await server.settle();

        expect(joined).toEqual([
            ["400", "static-priya"],
            ["401", "static-priya"],
            ["200", null],
        ]);
    });
});

describe("matching events to incidents", () => {
    it("keeps an event for an unknown bot unmatched until that bot is associated, then attaches it only there", async () => {
        const server = makeServer();
        const other = seedIncident(server, "bot_other", "Unrelated incident");

        // A webhook can arrive before the Create Bot response has been stored.
        const early = webhookId();
        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_new", text: "can everyone hear me" }),
            { id: early },
        );
        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_new", code: "in_waiting_room", atSec: 2 }),
        );
        await server.settle();
        expect(server.webhookEvents.get(early)?.status).toBe("unmatched");
        expect(server.store.listUtterances(other.id)).toHaveLength(0);

        // Now Create Bot returns that bot ID for a new incident.
        server.recall.respond({ status: 201, body: { id: "bot_new", metadata: {} } });
        const created = server.lifecycle.createLiveIncident({
            title: "Login failures",
            meetingUrl: "https://meet.google.com/xyz-abcd-efg",
        });
        await server.settle();

        expect(server.webhookEvents.get(early)?.status).toBe("processed");
        expect(server.webhookEvents.get(early)?.incidentId).toBe(created.id);
        expect(server.store.listUtterances(created.id).map((u) => u.text)).toEqual([
            "can everyone hear me",
        ]);
        expect(server.store.getIncident(created.id)?.state).toBe("waiting_room");
        expect(server.store.listUtterances(other.id)).toHaveLength(0);
    });

    it("never attaches events from bots this app did not create", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_mine");

        const id = webhookId();
        await postWebhook(
            server,
            "status",
            statusEvent({
                botId: "bot_someone_else",
                code: "done",
                atSec: 5,
                metadata: { team: "x" },
            }),
            { id },
        );
        await server.settle();

        expect(server.webhookEvents.get(id)?.status).toBe("unmatched");
        expect(server.store.getIncident(incident.id)?.state).toBe("recording");
        expect(server.store.listActivity(incident.id)).toHaveLength(0);
    });

    it("refuses a match when the bot's metadata names a different incident", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");

        const id = webhookId();
        await postWebhook(
            server,
            "realtime",
            transcriptEvent({ botId: "bot_1", incidentId: "inc_somewhere_else", text: "hello" }),
            { id },
        );
        await server.settle();

        expect(server.webhookEvents.get(id)?.status).toBe("unmatched");
        expect(server.store.listUtterances(incident.id)).toHaveLength(0);
    });
});

describe("bot status", () => {
    it("follows Recall's lifecycle and ignores statuses older than the last one applied", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        server.store.updateIncident(incident.id, { state: "joining" });

        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "in_waiting_room", atSec: 2 }),
        );
        await server.settle();
        expect(server.store.getIncident(incident.id)?.stateDetail).toBe(
            "Waiting for a host to admit 'Incident Scribe' in Google Meet",
        );

        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "in_call_recording", atSec: 10 }),
        );
        // Delivered late: older than the recording status already applied.
        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "joining_call", atSec: 1 }),
        );
        await server.settle();

        const recording = server.store.getIncident(incident.id);
        expect(recording?.state).toBe("recording");
        expect(recording?.recordingStartedAt).toBe(new Date(NOW_MS + 10_000).toISOString());

        await postWebhook(
            server,
            "status",
            statusEvent({
                botId: "bot_1",
                code: "call_ended",
                subCode: "bot_received_leave_call",
                atSec: 300,
            }),
        );
        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "done", atSec: 302 }),
        );
        await server.settle();

        // call_ended moves the incident to "ending". With no model configured,
        // the finalizer then completes it straight away (transcript-only mode).
        const ended = server.store.getIncident(incident.id);
        expect(["ending", "completed"]).toContain(ended?.state);
        expect(ended?.endedAt).toBe(new Date(NOW_MS + 300_000).toISOString());
    });

    it("never lets a later or older status overwrite a terminal state", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        server.store.updateIncident(incident.id, { state: "joining" });

        await postWebhook(
            server,
            "status",
            statusEvent({
                botId: "bot_1",
                code: "fatal",
                subCode: "meeting_link_invalid",
                atSec: 20,
            }),
        );
        await server.settle();
        const failed = server.store.getIncident(incident.id);
        expect(failed?.state).toBe("failed");
        expect(failed?.stateDetail).toMatch(/link is invalid/);

        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "in_waiting_room", atSec: 5 }),
        );
        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "in_call_recording", atSec: 30 }),
        );
        await server.settle();
        expect(server.store.getIncident(incident.id)?.state).toBe("failed");
    });

    it("does not move an incident back into the call once it has ended", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");
        server.store.updateIncident(incident.id, { state: "finalizing" });

        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "done", atSec: 400 }),
        );
        await server.settle();
        expect(server.store.getIncident(incident.id)?.state).toBe("finalizing");
    });

    it("records unknown status codes as activity instead of failing", async () => {
        const server = makeServer();
        const incident = seedIncident(server, "bot_1");

        const id = webhookId();
        await postWebhook(
            server,
            "status",
            statusEvent({ botId: "bot_1", code: "some_future_status", atSec: 40 }),
            { id },
        );
        await server.settle();

        expect(server.webhookEvents.get(id)?.status).toBe("processed");
        expect(server.store.getIncident(incident.id)?.state).toBe("recording");
        expect(server.store.listActivity(incident.id).map((a) => a.message)).toEqual([
            expect.stringContaining("some_future_status"),
        ]);
    });

    it("accepts the signed headers on both routes", async () => {
        const server = makeServer();
        const raw = JSON.stringify(statusEvent({ botId: "bot_x", code: "joining_call", atSec: 1 }));
        for (const route of ["realtime", "status"]) {
            const response = await request(server.webhookApp)
                .post(`/webhooks/recall/${route}`)
                .set(signedHeaders(raw))
                .send(raw);
            expect(response.status).toBe(200);
        }
    });

    it("answers body errors with a short JSON error, never a stack trace", async () => {
        const server = makeServer();
        for (const encoding of ["gzip", "x-foo"]) {
            const response = await request(server.webhookApp)
                .post("/webhooks/recall/status")
                .set("content-type", "application/json")
                .set("content-encoding", encoding)
                .send("not compressed");
            expect(response.status).toBe(415);
            expect(response.body).toEqual({ error: "bad request" });
            expect(response.text).not.toMatch(/node_modules|at /);
        }
        expect(countRows(server, "webhook_events")).toBe(0);
    });
});
