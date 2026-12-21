/**
 * WCAG contrast check for the dashboard's color tokens, in both themes.
 *
 *   npm run contrast:check
 *
 * Reads src/web/styles/tokens.css (every color is `light-dark(#light, #dark)`)
 * and checks two sets of foreground/background pairs:
 *
 *   1. Pairs found automatically in src/web/styles/app.css: any rule that sets
 *      both `color: var(--a)` and a `background` of `var(--b)`. A rule that
 *      sets only a color is checked against every page surface it can sit on.
 *   2. The pairs listed below, where the text color and the background come
 *      from different rules (a muted timestamp inside a selected claim, say).
 *
 * Normal text needs 4.5:1, large text 3:1, and UI graphics (input edges,
 * focus rings, the recording dot) 3:1. Exits non-zero on any failure.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Kind = "text" | "large" | "ui";
type Theme = "light" | "dark";

interface Pair {
    fg: string;
    bg: string;
    kind: Kind;
    where: string;
}

const root = fileURLToPath(new URL("..", import.meta.url));
const tokensCss = readFileSync(`${root}src/web/styles/tokens.css`, "utf8");
const appCss = readFileSync(`${root}src/web/styles/app.css`, "utf8");

const MINIMUM: Record<Kind, number> = { text: 4.5, large: 3, ui: 3 };

/** Backgrounds that ordinary text can sit on without its own rule setting one. */
const PAGE_SURFACES = ["canvas", "canvas-wash", "surface", "surface-tint"];

/** Text tokens that only ever appear on their own paired background. */
const PAIRED_ONLY = /^(on-primary|on-danger|sim-ink|sim-pill-ink|avatar-\d-ink)$/;

/** Text inside a container whose background is set by an ancestor rule. */
const NESTED: Pair[] = [
    // Body copy and headings on every surface.
    ...["ink", "ink-2", "muted", "link"].flatMap((fg) =>
        [...PAGE_SURFACES, "primary-50"].map((bg) => ({
            fg,
            bg,
            kind: "text" as const,
            where: "body text on page surfaces and the replay card wash",
        })),
    ),
    { fg: "placeholder", bg: "surface", kind: "text", where: "input placeholder" },
    { fg: "muted", bg: "surface-sunk", kind: "text", where: "neutral pills, chips, tab counts" },
    { fg: "ink-2", bg: "surface-sunk", kind: "text", where: "chip text, quotes, inbound bubbles" },
    { fg: "ink", bg: "surface-sunk", kind: "text", where: "selected segment label" },
    // Selected evidence: the claim and the transcript lines it cites.
    { fg: "ink", bg: "primary-100", kind: "text", where: "selected claim and cited line text" },
    { fg: "ink-2", bg: "primary-100", kind: "text", where: "kind label in a selected claim" },
    { fg: "muted", bg: "primary-100", kind: "text", where: "timestamps in a selected claim" },
    { fg: "link", bg: "primary-100", kind: "text", where: "ref chips, evidence label" },
    { fg: "link", bg: "surface", kind: "text", where: "ref chip inside a selected claim" },
    { fg: "ink-2", bg: "primary-50", kind: "text", where: "info alert" },
    // Status-colored containers.
    { fg: "warn-ink", bg: "warn-bg", kind: "text", where: "admit callout, warn alerts" },
    { fg: "danger", bg: "danger-bg", kind: "text", where: "errors, recording chip" },
    { fg: "success-ink", bg: "success-bg", kind: "text", where: "complete chip" },
    { fg: "sim-ink", bg: "sim-bg", kind: "text", where: "simulation banner" },
    // Buttons: white text across the whole gradient and in every state.
    ...["primary-top", "primary-bottom", "primary-hover", "primary-press"].map((bg) => ({
        fg: "on-primary",
        bg,
        kind: "text" as const,
        where: "primary button and Jump to latest",
    })),
    { fg: "on-primary", bg: "primary", kind: "ui", where: "checked task box tick" },
    { fg: "on-danger", bg: "danger-solid-hover", kind: "text", where: "Stop capture, hover" },
    { fg: "danger", bg: "danger-bg", kind: "text", where: "quiet Delete, hover" },
    // UI graphics that carry meaning.
    // Inputs, switches and task boxes only sit on cards; disabled ones are exempt.
    { fg: "field-edge", bg: "surface", kind: "ui", where: "input, switch track, task box edges" },
    ...["surface", "canvas", "primary-100"].map((bg) => ({
        fg: "focus",
        bg,
        kind: "ui" as const,
        where: "focus ring",
    })),
    { fg: "primary", bg: "surface", kind: "ui", where: "switch on, active tab underline" },
    { fg: "primary", bg: "primary-100", kind: "ui", where: "evidence highlight border" },
    { fg: "rec", bg: "surface", kind: "ui", where: "recording dot in the incident list" },
    { fg: "rec", bg: "rec-bg", kind: "ui", where: "recording dot in the capture chip" },
    { fg: "danger", bg: "rec-bg", kind: "text", where: "Recording label in the capture chip" },
    { fg: "success", bg: "surface-sunk", kind: "ui", where: "status chip dot" },
    ...["kind-observation", "kind-hypothesis", "kind-decision", "kind-attempt", "kind-result"].map(
        (fg) => ({ fg, bg: "surface", kind: "ui" as const, where: "timeline rail dot" }),
    ),
];

// ---------- Parsing ----------

function parseTokens(css: string): Record<Theme, Map<string, string>> {
    const themes = { light: new Map<string, string>(), dark: new Map<string, string>() };
    const hex = "#[0-9a-fA-F]{3,8}";
    const both = new RegExp(`--([\\w-]+):\\s*light-dark\\((${hex}),\\s*(${hex})\\)`, "g");
    const single = new RegExp(`--([\\w-]+):\\s*(${hex})\\s*;`, "g");
    for (const [, name, light, dark] of css.matchAll(both)) {
        themes.light.set(name, light);
        themes.dark.set(name, dark);
    }
    for (const [, name, value] of css.matchAll(single)) {
        themes.light.set(name, value);
        themes.dark.set(name, value);
    }
    return themes;
}

function pairsFromStylesheet(css: string): Pair[] {
    const pairs: Pair[] = [];
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, selector, body] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const fg = /(?:^|[;\s])color:\s*var\(--([\w-]+)\)/.exec(body)?.[1];
        if (!fg) continue;
        const bg = /background(?:-color)?:\s*var\(--([\w-]+)\)/.exec(body)?.[1];
        const where = selector.trim().replace(/\s+/g, " ");
        if (bg) {
            pairs.push({ fg, bg, kind: "text", where });
        } else if (where.includes("::placeholder")) {
            // Placeholders only appear inside inputs, which are always --surface.
            pairs.push({ fg, bg: "surface", kind: "text", where });
        } else if (!PAIRED_ONLY.test(fg)) {
            for (const surface of PAGE_SURFACES) {
                pairs.push({ fg, bg: surface, kind: "text", where: `${where} (on --${surface})` });
            }
        }
    }
    return pairs;
}

// ---------- WCAG math ----------

function rgba(hex: string): [number, number, number, number] {
    let h = hex.slice(1);
    if (h.length <= 4) h = [...h].map((c) => c + c).join("");
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
}

function luminance([r, g, b]: number[]): number {
    const channel = (value: number) => {
        const c = value / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** Composites a translucent foreground over its background before measuring. */
function ratio(fgHex: string, bgHex: string): number {
    const bg = rgba(bgHex);
    const fg = rgba(fgHex);
    const mixed = fg.slice(0, 3).map((c, i) => c * fg[3] + bg[i] * (1 - fg[3]));
    const [a, b] = [luminance(mixed), luminance(bg)].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
}

// ---------- Run ----------

const tokens = parseTokens(tokensCss);
const seen = new Set<string>();
const pairs = [...pairsFromStylesheet(appCss), ...NESTED].filter((pair) => {
    const key = `${pair.fg}|${pair.bg}|${pair.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
});

let failures = 0;
let checks = 0;
const missing = new Set<string>();

for (const theme of ["light", "dark"] as const) {
    for (const pair of pairs) {
        const fg = tokens[theme].get(pair.fg);
        const bg = tokens[theme].get(pair.bg);
        if (!fg || !bg) {
            missing.add(!fg ? pair.fg : pair.bg);
            continue;
        }
        if (rgba(bg)[3] < 1) continue; // translucent backgrounds are decoration, not text grounds
        checks++;
        const value = ratio(fg, bg);
        if (value < MINIMUM[pair.kind]) {
            failures++;
            console.log(
                `FAIL ${theme.padEnd(5)} --${pair.fg} on --${pair.bg}: ${value.toFixed(2)}:1 ` +
                    `(needs ${MINIMUM[pair.kind]}:1 for ${pair.kind}) — ${pair.where}`,
            );
        }
    }
}

if (missing.size > 0) {
    failures += missing.size;
    console.log(`FAIL unknown tokens referenced: ${[...missing].map((t) => `--${t}`).join(", ")}`);
}

console.log(
    failures === 0
        ? `contrast:check passed — ${checks} pair checks across light and dark themes.`
        : `contrast:check failed — ${failures} of ${checks} checks below WCAG AA.`,
);
process.exitCode = failures === 0 ? 0 : 1;
