/**
 * Test a live call on your own: send a second Recall bot into your meeting
 * that *speaks* scripted lines, so Incident Scribe has someone to transcribe.
 * Run two of these, a minute apart, and the second one is a late joiner that
 * should receive a catch-up.
 *
 *   npm run speaker -- <meeting url> "<display name>" "line one" "line two" "@pause 20" "line three"
 *
 * How it works: the bot is created with automatic_audio_output (a short
 * silent clip, which Recall requires before Output Audio can be used), then
 * each line is rendered to MP3 and played with the Output Audio endpoint:
 * https://docs.recall.ai/docs/output-audio-in-meetings
 *
 * Requirements: macOS (`say` for text-to-speech) and ffmpeg (`brew install ffmpeg`).
 * Uses RECALL_REGION and RECALL_API_KEY from .env. Each speaker bot is billed
 * like any other bot. On Google Meet you have to admit it from the lobby.
 *
 * This is a development tool, not part of the app.
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [meetingUrl, name, ...lines] = process.argv.slice(2);
const region = process.env.RECALL_REGION;
const apiKey = process.env.RECALL_API_KEY;
const voice = process.env.SPEAKER_VOICE ?? "Samantha";

if (!meetingUrl || !name || lines.length === 0) {
    console.error('usage: npm run speaker -- <meeting url> "<name>" "line" ["@pause 10"] ...');
    process.exit(1);
}
if (!region || !apiKey) {
    console.error("Set RECALL_REGION and RECALL_API_KEY in .env");
    process.exit(1);
}

const base = `https://${region}.recall.ai/api/v1`;
const headers = { Authorization: apiKey, "content-type": "application/json" };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "speaker-bot-"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message: string) =>
    console.log(`${new Date().toISOString().slice(11, 19)} [${name}] ${message}`);

/** Text to base64 MP3 with macOS `say` and ffmpeg. Returns the clip and its length. */
function speech(text: string, index: number): { b64: string; seconds: number } {
    const aiff = path.join(tmp, `${index}.aiff`);
    const mp3 = path.join(tmp, `${index}.mp3`);
    execFileSync("say", ["-v", voice, "-o", aiff, text]);
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", aiff, "-b:a", "64k", mp3]);
    const seconds = Number(
        execFileSync("ffprobe", [
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "csv=p=0",
            mp3,
        ])
            .toString()
            .trim(),
    );
    return { b64: fs.readFileSync(mp3).toString("base64"), seconds };
}

function silence(): string {
    const mp3 = path.join(tmp, "silence.mp3");
    execFileSync("ffmpeg", [
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=16000:cl=mono",
        "-t",
        "0.5",
        "-b:a",
        "32k",
        mp3,
    ]);
    return fs.readFileSync(mp3).toString("base64");
}

async function main(): Promise<void> {
    const created = await fetch(`${base}/bot/`, {
        method: "POST",
        headers,
        body: JSON.stringify({
            meeting_url: meetingUrl,
            bot_name: name,
            metadata: { role: "test-speaker" },
            // The speaker records nothing and Recall stores nothing for it.
            recording_config: { retention: null },
            automatic_audio_output: {
                in_call_recording: { data: { kind: "mp3", b64_data: silence() } },
            },
            automatic_leave: { waiting_room_timeout: 300 },
        }),
    });
    const bot = (await created.json()) as { id?: string };
    if (!bot.id) {
        log(`Create Bot failed: HTTP ${created.status}`);
        process.exit(1);
    }
    log(`created bot ${bot.id}; admit "${name}" in the meeting`);

    // Wait until it is in the call. On Google Meet a host has to admit it.
    for (let attempt = 0; ; attempt++) {
        const response = await fetch(`${base}/bot/${bot.id}/`, { headers });
        const status = (
            (await response.json()) as { status_changes?: { code: string }[] }
        ).status_changes?.at(-1)?.code;
        if (status === "in_call_recording") break;
        if (status === "fatal" || status === "done" || status === "call_ended") {
            log(`bot ended before speaking (${status})`);
            process.exit(1);
        }
        if (attempt % 5 === 0) log(`waiting (${status ?? "unknown"})`);
        await sleep(2000);
    }
    await sleep(2000);

    for (const [index, line] of lines.entries()) {
        const pause = line.match(/^@pause\s+(\d+)$/);
        if (pause) {
            await sleep(Number(pause[1]) * 1000);
            continue;
        }
        const { b64, seconds } = speech(line, index);
        const response = await fetch(`${base}/bot/${bot.id}/output_audio/`, {
            method: "POST",
            headers,
            body: JSON.stringify({ kind: "mp3", b64_data: b64 }),
        });
        log(`${response.ok ? "said" : `failed (HTTP ${response.status})`}: ${line}`);
        // Wait for the clip to finish, plus a short gap between speakers' turns.
        await sleep((seconds + 2.5) * 1000);
    }

    await sleep(10_000);
    await fetch(`${base}/bot/${bot.id}/leave_call/`, { method: "POST", headers });
    log("left the call");
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
