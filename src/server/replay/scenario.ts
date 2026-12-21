/**
 * The simulated incident: a fictional payments-API outage, written as a
 * script and turned into webhook payloads with the same shape Recall sends
 * from a real Google Meet call (API v1.11). Replay feeds these payloads
 * through the same normalize-and-ingest path as live webhooks, including the
 * word-by-word partial transcripts behind live captions.
 *
 * Everything here is invented. Times are seconds from the start of the
 * simulation.
 */

export interface ScenarioEvent {
    atSec: number;
    /** Which listener Recall would deliver this to. */
    route: "realtime" | "status";
    payload: unknown;
}

interface Person {
    id: number;
    name: string;
    isHost: boolean;
    /** Google Meet's static ID; null for anonymous guests. */
    staticId: string | null;
}

const JORDAN: Person = { id: 100, name: "Jordan Lee", isHost: true, staticId: "static-jordan" };
const ALEX: Person = { id: 200, name: "Alex Kim", isHost: false, staticId: "static-alex" };
const PRIYA: Person = { id: 300, name: "Priya Shah", isHost: false, staticId: null };

/** Seconds into the simulation when the bot starts recording. Offsets in payloads are relative to this. */
const RECORDING_STARTS_AT = 8;

type Step =
    | { at: number; status: string; subCode?: string }
    | { at: number; artifact: "recording" | "transcript"; code: string }
    | { at: number; join: Person }
    | { at: number; leave: Person }
    | { at: number; chat: Person; text: string }
    | { at: number; say: Person; text: string };

/**
 * The script. Transcript text is written the way Recall's low-latency
 * transcription delivers it: lowercase, no punctuation, numbers as digits.
 */
const SCRIPT: Step[] = [
    { at: 0, status: "joining_call" },
    { at: 3, status: "in_waiting_room" },
    { at: 7.5, status: "in_call_not_recording" },
    { at: RECORDING_STARTS_AT, status: "in_call_recording" },
    { at: 8.1, join: JORDAN },
    { at: 8.1, join: ALEX },
    {
        at: 12,
        say: JORDAN,
        text: "we are investigating elevated errors on the payments api starting at 1002 the checkout error rate rose to 35 percent and some checkout requests are failing",
    },
    {
        at: 22,
        say: ALEX,
        text: "i see the same thing in the dashboards p99 latency on the payments service is up to 4 seconds",
    },
    {
        at: 31,
        say: JORDAN,
        text: "a deployment of payments api version 2.14 went out about 20 minutes ago",
    },
    {
        at: 39,
        say: ALEX,
        text: "database connection pool exhaustion is a hypothesis but we have not confirmed the cause",
    },
    { at: 48, say: JORDAN, text: "alex will check the database connection metrics" },
    { at: 56, say: ALEX, text: "connection pool usage is at 98 percent on the primary database" },
    {
        at: 65,
        say: JORDAN,
        text: "let's roll back the last deploy to version 2.13 i will start the rollback now",
    },
    // A responder joins after the call has real context: the catch-up moment.
    { at: 78, join: PRIYA },
    { at: 84, chat: PRIYA, text: "joining late, reading the catch-up now" },
    { at: 92, say: PRIYA, text: "this is priya i will take the customer status page update" },
    { at: 102, say: JORDAN, text: "the rollback to version 2.13 is complete" },
    {
        at: 111,
        say: ALEX,
        text: "the error rate is back to normal in our monitoring and checkout requests are succeeding again",
    },
    {
        at: 121,
        say: JORDAN,
        text: "we still have not established the root cause alex will review the deployment logs and document the findings",
    },
    { at: 132, leave: PRIYA },
    { at: 136, status: "call_ended", subCode: "bot_received_leave_call" },
    { at: 138, artifact: "transcript", code: "done" },
    { at: 138, artifact: "recording", code: "done" },
    { at: 138.2, status: "done" },
];

/** The scenario's events for a given bot ID and wall-clock start. */
export function buildScenario(botId: string, startMs: number): ScenarioEvent[] {
    const bot = { id: botId, metadata: {} };
    const recording = { id: `${botId}-recording`, metadata: {} };
    const iso = (atSec: number) => new Date(startMs + atSec * 1000).toISOString();
    const relative = (atSec: number) => Math.max(0, atSec - RECORDING_STARTS_AT);

    return SCRIPT.map((step): ScenarioEvent | ScenarioEvent[] => {
        if ("status" in step) {
            return {
                atSec: step.at,
                route: "status",
                payload: {
                    event: `bot.${step.status}`,
                    data: {
                        bot,
                        data: {
                            code: step.status,
                            sub_code: step.subCode ?? null,
                            updated_at: iso(step.at),
                        },
                    },
                },
            };
        }
        if ("artifact" in step) {
            return {
                atSec: step.at,
                route: "status",
                payload: {
                    event: `${step.artifact}.${step.code}`,
                    data: {
                        bot,
                        recording,
                        data: { code: step.code, sub_code: null, updated_at: iso(step.at) },
                    },
                },
            };
        }
        if ("say" in step) {
            const spoken = words(step.text, step.at, relative, iso);
            const transcript = (event: string, atSec: number, upTo: number): ScenarioEvent => ({
                atSec,
                route: "realtime",
                payload: {
                    event,
                    data: {
                        bot,
                        recording,
                        transcript: { id: `${botId}-transcript`, metadata: {} },
                        data: { words: spoken.slice(0, upTo), participant: participant(step.say) },
                    },
                },
            });
            const wordSec = speechSeconds(step.text) / spoken.length;
            return [
                // Live caption text grows word by word while the person speaks,
                // each partial arriving a moment after its last word ends.
                ...spoken.map((_, i) =>
                    transcript("transcript.partial_data", step.at + (i + 1) * wordSec + 0.3, i + 1),
                ),
                // Finalized ~1 s after speech ends.
                transcript(
                    "transcript.data",
                    step.at + speechSeconds(step.text) + 1,
                    spoken.length,
                ),
            ];
        }
        const person = "join" in step ? step.join : "leave" in step ? step.leave : step.chat;
        const action = "join" in step ? "join" : "leave" in step ? "leave" : "chat_message";
        return {
            atSec: step.at,
            route: "realtime",
            payload: {
                event: `participant_events.${action}`,
                data: {
                    bot,
                    recording,
                    data: {
                        action,
                        participant: participant(person),
                        timestamp: { relative: relative(step.at), absolute: iso(step.at) },
                        data: "chat" in step ? { text: step.text, to: "everyone" } : null,
                    },
                },
            },
        };
    })
        .flat()
        .sort((a, b) => a.atSec - b.atSec);
}

/** Length of the simulation in seconds. */
export function scenarioDurationSec(): number {
    return Math.max(...buildScenario("x", 0).map((event) => event.atSec));
}

function participant(person: Person) {
    return {
        id: person.id,
        name: person.name,
        is_host: person.isHost,
        platform: "desktop",
        extra_data: { google_meet: { static_participant_id: person.staticId } },
    };
}

// Roughly 2.5 words per second of speech.
function speechSeconds(text: string): number {
    return text.split(" ").length / 2.5;
}

function words(
    text: string,
    atSec: number,
    relative: (s: number) => number,
    iso: (s: number) => string,
) {
    const list = text.split(" ");
    const step = speechSeconds(text) / list.length;
    return list.map((word, i) => {
        const start = atSec + i * step;
        const end = start + step * 0.9;
        return {
            text: word,
            start_timestamp: { relative: relative(start), absolute: iso(start) },
            end_timestamp: { relative: relative(end), absolute: iso(end) },
        };
    });
}
