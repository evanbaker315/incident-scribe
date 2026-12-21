/**
 * Behavioral check of the dashboard in a real browser.
 *
 *   npm run ui:check
 *
 * Needs the dev server running (npm run dev) and Google Chrome installed.
 *   UI_URL       dashboard address, default http://localhost:5173
 *   CHROME_PATH  Chrome binary, default the macOS install location
 *   UI_SPEED     simulation speed (1-100), default 25
 *
 * It runs the simulated incident end to end and exercises every interaction
 * the dashboard adds on top of the data: evidence selection, the replaced
 * entries disclosure, live captions, the zero-data-retention switch, the
 * recovered-line pill and reconciliation panel, chat/activity tabs, Jump to
 * latest, the auto catch-up switch, postmortem regeneration, the postmortem
 * page, editing and the revision picker, theme persistence, the severity
 * control, the diagnostics pages, the Slack/Discord options and indicator
 * (whether or not targets are configured; it never posts) and the phone column
 * switcher. Any console error or
 * /api response of 400 or above fails the run. The incident it creates is
 * deleted through the UI at the end (or through the API if a step failed).
 */
import { chromium, type Browser, type Page, type Response } from "playwright-core";

const BASE_URL = (process.env.UI_URL ?? "http://localhost:5173").replace(/\/$/, "");
const CHROME_PATH =
    process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SPEED = Number(process.env.UI_SPEED ?? 25);

interface StepResult {
    name: string;
    ok: boolean;
    note?: string;
}

const results: StepResult[] = [];
const problems: string[] = [];

async function step(name: string, run: () => Promise<string | void>): Promise<boolean> {
    try {
        const note = await run();
        results.push({ name, ok: true, note: note || undefined });
        return true;
    } catch (error) {
        const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
        results.push({ name, ok: false, note: message });
        return false;
    }
}

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}

/** Fails the run on console errors, uncaught exceptions and failing API calls. */
function watch(page: Page, label: string) {
    page.on("console", (message) => {
        if (message.type() === "error")
            problems.push(`[${label}] console error: ${message.text()}`);
    });
    page.on("pageerror", (error) => problems.push(`[${label}] page error: ${error.message}`));
    page.on("response", (response: Response) => {
        const url = new URL(response.url());
        if (url.pathname.startsWith("/api/") && response.status() >= 400) {
            problems.push(
                `[${label}] ${response.request().method()} ${url.pathname} -> ${response.status()}`,
            );
        }
    });
}

async function main() {
    let browser: Browser | undefined;
    let incidentId: string | null = null;
    let deleted = false;

    try {
        browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
        const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        const page = await context.newPage();
        watch(page, "desktop");

        await page.goto(`${BASE_URL}/`);
        await page.getByRole("heading", { name: "A live scribe for incident response." }).waitFor();

        await step("severity control keeps and resets to Not set (no submit)", async () => {
            const control = page.getByTestId("severity-control");
            const checked = () =>
                control
                    .locator("input:checked")
                    .evaluate((input) => (input as HTMLInputElement).value);
            assert((await checked()) === "", "Not set is not the default");
            if (await page.locator(".new-incident fieldset:disabled").first().isVisible()) {
                return "form disabled (live capture off); default verified only";
            }
            await control.getByRole("radio", { name: "SEV2", exact: true }).click();
            assert((await checked()) === "SEV2", "SEV2 did not become selected");
            await control.getByRole("radio", { name: "Not set", exact: true }).click();
            assert((await checked()) === "", "could not return to Not set");
        });

        const health = (await (await page.request.get(`${BASE_URL}/api/health`)).json()) as {
            outputs?: {
                slack: { configured: boolean };
                discord: { configured: boolean };
                replaySendsOutputs?: boolean;
            };
        };

        await step(
            "Slack and Discord options start unchecked; unconfigured ones say why",
            async () => {
                const notes: string[] = [];
                for (const target of ["slack", "discord"] as const) {
                    const box = page.getByTestId(`post-to-${target}`);
                    assert((await box.count()) === 1, `${target} checkbox missing`);
                    assert(!(await box.isChecked()), `${target} is checked by default`);
                    const reason = page.locator(`#output-${target}-reason`);
                    if (health.outputs?.[target].configured) {
                        assert(
                            (await reason.count()) === 0,
                            `${target} configured but shows a reason`,
                        );
                        if (await box.isEnabled()) {
                            // Toggle only; the form is never submitted.
                            await box.check();
                            await box.uncheck();
                            notes.push(`${target} configured, toggles`);
                        } else {
                            notes.push(`${target} configured (form disabled: live capture off)`);
                        }
                    } else {
                        assert(await box.isDisabled(), `${target} unconfigured but enabled`);
                        assert(
                            (await reason.textContent())?.includes("Not configured"),
                            `${target} disabled without a reason`,
                        );
                        notes.push(`${target} not configured, disabled with reason`);
                    }
                }
                assertNoWebhookUrl(await page.content());
                return notes.join("; ");
            },
        );
        await step("zero data retention switch: present, off by default (no submit)", async () => {
            const zdr = page.getByTestId("zdr-checkbox");
            assert((await zdr.count()) === 1, "ZDR switch missing");
            assert(!(await zdr.isChecked()), "ZDR is on by default");
            const help = await page.locator("#zdr-help").textContent();
            assert(
                help?.includes("Recall won't retain recording media for this call."),
                "ZDR helper text missing",
            );
        });

        await step("theme toggle cycles and persists across reload", async () => {
            const toggle = page.locator(".theme-toggle");
            const theme = () =>
                page.evaluate(() => document.documentElement.dataset.theme ?? "system");
            const start = await theme();
            // Cycle to dark wherever we started: system -> light -> dark.
            for (let i = 0; i < 3 && (await theme()) !== "dark"; i++) await toggle.click();
            assert((await theme()) === "dark", `expected dark, got ${await theme()}`);
            await page.reload();
            await page
                .getByRole("heading", { name: "A live scribe for incident response." })
                .waitFor();
            assert((await theme()) === "dark", "dark theme was not kept after reload");
            const background = await page.evaluate(
                () => getComputedStyle(document.body).backgroundColor,
            );
            assert(background === "rgb(11, 18, 32)", `dark canvas not applied (${background})`);
            await toggle.click(); // dark -> system
            await page.reload();
            await page
                .getByRole("heading", { name: "A live scribe for incident response." })
                .waitFor();
            assert((await theme()) === "system", "system theme was not restored");
            return `started at ${start}`;
        });

        const started = await step("start the simulated incident from the home page", async () => {
            // The UI button posts {}; the speed is raised here so the run is quick.
            await page.route("**/api/replay", (route) =>
                route.continue({ postData: JSON.stringify({ speed: SPEED }) }),
            );
            await page.getByRole("button", { name: "Run simulated incident" }).click();
            await page.waitForURL(/\/incidents\/[^/]+$/);
            incidentId = decodeURIComponent(new URL(page.url()).pathname.split("/").pop() ?? "");
            await page.locator(".sim-banner").waitFor();
            return incidentId;
        });

        if (started && incidentId) {
            await step("live captions appear while someone speaks", async () => {
                const caption = page.getByTestId("caption").first();
                await caption.waitFor({ timeout: 60_000 });
                const text = caption.locator(".caption-text");
                const words = (await text.textContent())?.trim() ?? "";
                assert(words.length > 0, "caption has no text");
                const style = await text.evaluate((el) => getComputedStyle(el).fontStyle);
                assert(style === "italic", `caption text is ${style}, expected italic`);
                return `"${words}"`;
            });

            await step("simulation runs to completion", async () => {
                await page
                    .getByTestId("capture-chip")
                    .filter({ hasText: "Capture complete" })
                    .waitFor({ timeout: 180_000 });
                await page.locator(".postmortem-link").waitFor({ timeout: 60_000 });
                const lines = await page.locator(".utterance").count();
                const entries = await page.locator(".rail-item").count();
                assert(lines > 0 && entries > 0, "no transcript or timeline rendered");
                return `${lines} transcript lines, ${entries} timeline entries`;
            });

            await step("captions are gone once capture ends", async () => {
                const count = await page.getByTestId("caption").count();
                assert(count === 0, `${count} caption(s) still shown after the call ended`);
                assert(!(await page.locator(".captions").isVisible()), "caption box still shown");
            });

            await step("Slack and Discord indicator matches the configuration", async () => {
                const strip = page.getByTestId("outputs-strip");
                const banner = page.locator(".sim-banner");
                const anyConfigured =
                    health.outputs?.slack.configured || health.outputs?.discord.configured;
                if (health.outputs?.replaySendsOutputs) {
                    assert(
                        (await banner.textContent())?.includes("[Simulated]"),
                        "banner does not say replay posts, prefixed [Simulated]",
                    );
                    await strip.getByText("Posting updates to").waitFor();
                    await strip
                        .locator(
                            ".status-delivery-delivered, .status-delivery-failed, .status-delivery-ambiguous",
                        )
                        .first()
                        .waitFor({ timeout: 30_000 });
                    assert(
                        await strip
                            .getByRole("button", { name: "Post postmortem again" })
                            .isEnabled(),
                        "Post postmortem again is not available",
                    );
                    assertNoWebhookUrl(await page.content());
                    return "replay posts (REPLAY_SEND_OUTPUTS=1); statuses shown";
                }
                assert(
                    (await banner.textContent())?.includes("Nothing is sent"),
                    "banner no longer says nothing is sent",
                );
                if (anyConfigured) {
                    await strip.getByText("This incident does not post updates.").waitFor();
                    return "targets configured; simulation posts nothing";
                }
                assert((await strip.count()) === 0, "indicator shown with no target configured");
                return "no targets configured; indicator hidden";
            });

            await step("evidence select and clear", async () => {
                const claim = page.locator(".rail .claim-linked").first();
                await claim.click();
                assert((await claim.getAttribute("aria-pressed")) === "true", "claim not pressed");
                await page.locator(".evidence-bar").waitFor();
                const cited = await page.locator(".utterance.is-evidence").count();
                assert(cited > 0, "no transcript line highlighted");
                await page.locator(".evidence-bar").getByRole("button", { name: "Clear" }).click();
                await page.locator(".evidence-bar").waitFor({ state: "detached" });
                assert(
                    (await page.locator(".utterance.is-evidence").count()) === 0,
                    "highlight stayed",
                );
                assert(
                    (await claim.getAttribute("aria-pressed")) === "false",
                    "claim still pressed",
                );
                return `${cited} line(s) highlighted`;
            });

            await step("replaced entries disclosure", async () => {
                // The recorded scenario rarely revises an entry, so when this run has
                // none, a second page marks one entry replaced in the snapshot it
                // receives (nothing changes on the server).
                let target = page;
                let note: string | undefined;
                if ((await page.locator("details.replaced").count()) === 0) {
                    target = await browser!.newPage({ viewport: { width: 1280, height: 720 } });
                    watch(target, "fixture");
                    await target.route(/\/api\/incidents\/[^/]+$/, async (route) => {
                        const response = await route.fetch();
                        const snapshot = (await response.json()) as {
                            timeline: { id: string; supersededBy: string | null }[];
                        };
                        const [first, second] = snapshot.timeline;
                        if (first && second) first.supersededBy = second.id;
                        await route.fulfill({ response, json: snapshot });
                    });
                    await target.goto(`${BASE_URL}/incidents/${encodeURIComponent(incidentId!)}`);
                    note = "no replaced entries in this run; checked with a snapshot fixture";
                }
                const disclosure = target.locator("details.replaced");
                await disclosure.waitFor();
                assert(
                    (await disclosure.locator("summary").textContent())?.includes(
                        "1 replaced entry",
                    ),
                    "summary does not count the replaced entry",
                );
                await disclosure.locator("summary").click();
                assert(
                    await disclosure.evaluate((d) => (d as HTMLDetailsElement).open),
                    "did not open",
                );
                const inside = disclosure.locator(".rail-item.is-replaced");
                assert((await inside.count()) > 0, "no entries inside");
                assert(
                    (await inside.first().textContent())?.includes("Replaced by"),
                    "replaced entry does not say what replaced it",
                );
                if (target !== page) await target.close();
                return note;
            });

            await step("recovered line and reconciliation panel (snapshot fixture)", async () => {
                // A replay is never reconciled, so a second page marks one line as
                // recovered (re-numbered last, as the server would) and adds a
                // reconciliation summary to the snapshot it receives.
                const fixture = await browser!.newPage({ viewport: { width: 1280, height: 720 } });
                watch(fixture, "reconciliation fixture");
                let recoveredId = "";
                await fixture.route(/\/api\/incidents\/[^/]+$/, async (route) => {
                    const response = await route.fetch();
                    const snapshot = (await response.json()) as {
                        incident: { mode: string };
                        utterances: { id: string; seq: number; source?: string }[];
                        reconciliation?: unknown;
                    };
                    const lines = snapshot.utterances;
                    const pick = lines[2];
                    const seq = Math.max(...lines.map((u) => u.seq)) + 1;
                    recoveredId = `U${seq}`;
                    snapshot.utterances = [
                        ...lines.filter((u) => u !== pick),
                        { ...pick, id: recoveredId, seq, source: "recovered" },
                    ];
                    snapshot.incident.mode = "live";
                    snapshot.reconciliation = {
                        status: "done",
                        capturedLive: lines.length - 1,
                        storedTranscript: lines.length,
                        storedWords: lines.length * 12,
                        recovered: 1,
                        possibleDuplicates: 0,
                        rebuilt: true,
                        reason: null,
                        finishedAt: new Date().toISOString(),
                    };
                    await route.fulfill({ response, json: snapshot });
                });
                await fixture.goto(`${BASE_URL}/incidents/${encodeURIComponent(incidentId!)}`);
                const panel = fixture.getByTestId("reconciliation-panel");
                await panel.waitFor();
                const text = (await panel.textContent()) ?? "";
                for (const expected of [
                    "Captured live",
                    "Stored transcript",
                    "Recovered",
                    "1 utterance",
                    "Incident timeline rebuilt",
                ]) {
                    assert(text.includes(expected), `panel does not show "${expected}"`);
                }
                const ids = await fixture
                    .locator(".utterance .utterance-id")
                    .evaluateAll((els) => els.map((el) => el.textContent));
                assert(
                    ids.indexOf(recoveredId) === 2,
                    `recovered line not shown where it was said (position ${ids.indexOf(recoveredId)})`,
                );
                const pill = fixture.locator(".utterance.is-recovered .pill-recovered");
                assert(
                    (await pill.textContent()) === "Recovered after the call",
                    "recovered line has no pill",
                );
                await fixture.close();
            });

            await step("chat and activity tabs", async () => {
                const chatTab = page.getByRole("tab", { name: /Meeting chat/ });
                const activityTab = page.getByRole("tab", { name: /Activity/ });
                assert(
                    (await chatTab.getAttribute("aria-selected")) === "true",
                    "chat not default",
                );
                await activityTab.click();
                assert(
                    (await activityTab.getAttribute("aria-selected")) === "true",
                    "activity not selected",
                );
                assert(
                    await page.locator("#tabpanel-activity").isVisible(),
                    "activity panel hidden",
                );
                assert(
                    !(await page.locator("#tabpanel-chat").isVisible()),
                    "chat panel still shown",
                );
                await activityTab.press("ArrowRight");
                assert(
                    (await chatTab.getAttribute("aria-selected")) === "true",
                    "arrow key did not move",
                );
            });

            await step("jump to latest", async () => {
                const list = page.locator("ol.transcript");
                const scrollable = await list.evaluate(
                    (el) => el.scrollHeight > el.clientHeight + 48,
                );
                if (!scrollable) return "transcript fits without scrolling at this size";
                await list.evaluate((el) => {
                    el.scrollTop = 0;
                    el.dispatchEvent(new Event("scroll"));
                });
                const jump = page.getByRole("button", { name: "Jump to latest" });
                await jump.waitFor();
                await jump.click();
                await jump.waitFor({ state: "detached" });
                const atBottom = await list.evaluate(
                    (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 48,
                );
                assert(atBottom, "transcript did not return to the newest line");
            });

            await step("auto catch-up switch", async () => {
                const input = page.getByTestId("auto-catchup");
                const before = await input.isChecked();
                const toggle = async (expected: boolean) => {
                    const patched = page.waitForResponse(
                        (r) =>
                            r.request().method() === "PATCH" && r.url().includes("/api/incidents/"),
                    );
                    await page.locator(".switch", { has: input }).click();
                    assert((await patched).ok(), "PATCH failed");
                    await page.waitForFunction(
                        (value) =>
                            (
                                document.querySelector(
                                    '[data-testid="auto-catchup"]',
                                ) as HTMLInputElement
                            )?.checked === value,
                        expected,
                    );
                };
                await toggle(!before);
                await toggle(before);
                return `turned ${before ? "off" : "on"} and back`;
            });

            await step("regenerate the postmortem", async () => {
                const link = page.locator(".postmortem-link");
                const revision = Number(/(\d+)/.exec((await link.textContent()) ?? "")?.[1]);
                const posted = page.waitForResponse(
                    (r) => r.request().method() === "POST" && r.url().endsWith("/postmortem"),
                );
                await page.getByRole("button", { name: "Regenerate" }).click();
                assert((await posted).ok(), "regenerate request failed");
                await page
                    .locator(".postmortem-link", { hasText: `Draft revision ${revision + 1}` })
                    .waitFor({ timeout: 30_000 });
                return `revision ${revision} -> ${revision + 1}`;
            });

            await step("postmortem page", async () => {
                await page.locator(".postmortem-link").click();
                await page.waitForURL(/\/postmortem$/);
                await page.locator(".doc-sheet .markdown h1").waitFor();
                assert(await page.locator(".doc-toolbar").isVisible(), "toolbar missing");
                await page.mouse.wheel(0, 1500);
                const top = await page
                    .locator(".doc-toolbar")
                    .evaluate((el) => el.getBoundingClientRect().top);
                assert(top >= 0 && top < 120, `toolbar is not sticky (top ${top})`);
                await page.locator(".back-link").click();
                await page.waitForURL(/\/incidents\/[^/]+$/);
                await page.locator(".status-strip").waitFor();
            });

            await step(
                "edit the postmortem, browse revisions, regenerate as a new draft",
                async () => {
                    await page.locator(".postmortem-link").click();
                    await page.waitForURL(/\/postmortem$/);
                    await page.locator(".doc-sheet .markdown h1").waitFor();
                    const meta = page.locator(".doc-toolbar .postmortem-meta");
                    const base = Number(
                        /Revision (\d+)/.exec((await meta.textContent()) ?? "")?.[1],
                    );
                    assert(base > 0, "no revision number in the toolbar");

                    // Edit: Markdown on one side, the live preview on the other.
                    await page.getByRole("button", { name: "Edit", exact: true }).click();
                    const input = page.getByLabel("Markdown");
                    const original = await input.inputValue();
                    await input.fill(
                        `${original}\n## Reviewer note\n\nChecked by the incident commander.\n`,
                    );
                    await page
                        .locator(".editor-preview h2", { hasText: "Reviewer note" })
                        .waitFor({ timeout: 5_000 });
                    const saved = page.waitForResponse(
                        (r) => r.request().method() === "PUT" && r.url().endsWith("/postmortem"),
                    );
                    await page.getByRole("button", { name: "Save edit" }).click();
                    assert((await saved).ok(), "saving the edit failed");
                    await meta.filter({ hasText: `Revision ${base + 1}, edited` }).waitFor();
                    await page.locator(".doc-toolbar .status-edited").waitFor();
                    assert(
                        await page
                            .locator(".doc-sheet h2", { hasText: "Reviewer note" })
                            .isVisible(),
                        "the saved edit is not shown",
                    );

                    // An older revision is read-only.
                    const picker = page.getByTestId("revision-picker");
                    await picker.selectOption(String(1));
                    await page.getByText(`Viewing revision 1 of ${base + 1}`).waitFor();
                    assert(
                        !(await page
                            .getByRole("button", { name: "Edit", exact: true })
                            .isVisible()),
                        "an older revision offers Edit",
                    );
                    assert(
                        (await page
                            .locator(".doc-sheet h2", { hasText: "Reviewer note" })
                            .count()) === 0,
                        "revision 1 shows the edit",
                    );
                    await page.getByRole("button", { name: "Show the latest revision" }).click();

                    // The explicit way back to a generated draft; the edit stays in history.
                    const posted = page.waitForResponse(
                        (r) => r.request().method() === "POST" && r.url().endsWith("/postmortem"),
                    );
                    await page.getByRole("button", { name: "Regenerate as a new draft" }).click();
                    assert((await posted).ok(), "regenerate as a new draft failed");
                    await meta
                        .filter({ hasText: `Revision ${base + 2}, generated` })
                        .waitFor({ timeout: 30_000 });
                    const options = await picker.locator("option").allTextContents();
                    assert(
                        options.length === base + 2,
                        `${options.length} revisions in the picker`,
                    );
                    assert(
                        options.some((o) => o.startsWith(`Revision ${base + 1} · Edited`)),
                        "the edited revision is missing from the history",
                    );

                    await page.locator(".back-link").click();
                    await page.waitForURL(/\/incidents\/[^/]+$/);
                    await page.locator(".status-strip").waitFor();
                    return `revision ${base} -> ${base + 1} edited -> ${base + 2} generated`;
                },
            );

            await step("diagnostics tab and global page", async () => {
                await page
                    .locator(".status-strip")
                    .getByRole("link", { name: "Diagnostics" })
                    .click();
                await page.waitForURL(/\/diagnostics$/);
                // Replay feeds ingest directly, so there are no webhooks to trace.
                const empty = page.getByTestId("trace-empty");
                await empty.waitFor();
                assert(
                    (await empty.textContent())?.includes("simulated incident"),
                    "trace empty state does not explain replay",
                );
                const rows = await page.getByTestId("model-calls").locator("tbody tr").count();
                assert(rows > 0, "no model calls rendered");
                const latency = (await page.getByTestId("model-call-latency").textContent()) ?? "";
                assert(/p50 .* p95 /.test(latency), `no p50/p95 (${latency})`);
                assert(
                    (await page.getByTestId("create-bot-curl").count()) === 0,
                    "replay should have no Create Bot command",
                );
                await page.locator(".nav").getByRole("link", { name: "Diagnostics" }).click();
                await page.waitForURL(`${BASE_URL}/diagnostics`);
                await page.getByRole("heading", { name: "Diagnostics", level: 1 }).waitFor();
                await page.getByRole("heading", { name: "Model calls" }).waitFor();
                await page.goto(`${BASE_URL}/incidents/${encodeURIComponent(incidentId!)}`);
                await page.locator(".status-strip").waitFor();
                return `${rows} model call(s)`;
            });

            await step("phone column switcher at 390x844", async () => {
                const phone = await browser!.newPage({ viewport: { width: 390, height: 844 } });
                watch(phone, "phone");
                await phone.goto(`${BASE_URL}/incidents/${encodeURIComponent(incidentId!)}`);
                const switcher = phone.locator(".column-switcher");
                await switcher.waitFor();
                for (const name of ["Situation", "Transcript", "Timeline"]) {
                    await switcher.getByRole("button", { name }).click();
                    const id = `#column-${name.toLowerCase()}`;
                    assert(await phone.locator(id).isVisible(), `${name} column not shown`);
                    const shown = await phone
                        .locator(".workspace-columns > .column:visible")
                        .count();
                    assert(shown === 1, `${shown} columns visible instead of 1`);
                }
                const overflow = await phone.evaluate(
                    () => document.documentElement.scrollWidth - window.innerWidth,
                );
                assert(overflow <= 0, `page scrolls sideways by ${overflow}px`);
                await phone.close();
            });

            deleted = await step("delete the incident (with confirm)", async () => {
                await page.getByRole("button", { name: "Delete incident" }).click();
                await page.getByRole("button", { name: "Delete permanently" }).click();
                await page.waitForURL(`${BASE_URL}/`);
                const list = await page.request.get(`${BASE_URL}/api/incidents`);
                const ids = ((await list.json()) as { id: string }[]).map(
                    (incident) => incident.id,
                );
                assert(!ids.includes(incidentId!), "incident still listed");
            });
        }

        await context.close();
    } finally {
        if (incidentId && !deleted && browser) {
            // A step failed before the UI delete; remove the incident directly.
            const cleanup = await browser.newContext();
            await cleanup.request
                .delete(`${BASE_URL}/api/incidents/${encodeURIComponent(incidentId)}`, {
                    headers: { "Content-Type": "application/json" },
                    data: {},
                })
                .catch(() => undefined);
            await cleanup.close();
        }
        await browser?.close();
    }

    if (problems.length > 0) {
        results.push({
            name: "no console errors or failing /api responses",
            ok: false,
            note: problems.join("; "),
        });
    } else {
        results.push({ name: "no console errors or failing /api responses", ok: true });
    }

    const failed = results.filter((result) => !result.ok);
    console.log("\nui:check");
    for (const result of results) {
        console.log(
            `  ${result.ok ? "PASS" : "FAIL"}  ${result.name}${result.note ? ` — ${result.note}` : ""}`,
        );
    }
    console.log(
        failed.length === 0
            ? `\nAll ${results.length} checks passed.`
            : `\n${failed.length} of ${results.length} checks failed.`,
    );
    process.exitCode = failed.length === 0 ? 0 : 1;
}

/** Webhook URLs are secrets; their path shapes must never reach the page. */
function assertNoWebhookUrl(html: string) {
    assert(
        !/hooks\.slack\.com|\/services\/T|\/api\/webhooks\//.test(html),
        "a webhook URL appears in the page",
    );
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
