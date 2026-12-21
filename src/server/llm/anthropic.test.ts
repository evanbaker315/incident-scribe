import "dotenv/config";
import { describe, expect, it } from "vitest";
import type { Utterance } from "../../shared/domain";
import { AnalysisProposalSchema, guardProposal } from "../incidents/guards";
import { loadEnv } from "../config/env";
import { AnthropicProvider, toProposal, type WireAnalysis } from "./anthropic";
import { checkLlm } from "./index";
import type { AnalyzeInput } from "./provider";

describe("toProposal", () => {
    it("maps the flat wire format and drops items missing what their op needs", () => {
        const wire: WireAnalysis = {
            timeline: [
                {
                    op: "add",
                    id: null,
                    kind: "observation",
                    summary: "Error rate rose to 35",
                    speaker: "Sam",
                    hypothesisStatus: null,
                    evidence: ["U1"],
                    quote: null,
                },
                {
                    op: "add",
                    id: null,
                    kind: null,
                    summary: "No kind",
                    speaker: null,
                    hypothesisStatus: null,
                    evidence: ["U1"],
                    quote: null,
                },
                {
                    op: "update",
                    id: null,
                    kind: null,
                    summary: "No id",
                    speaker: null,
                    hypothesisStatus: null,
                    evidence: ["U1"],
                    quote: null,
                },
            ],
            actions: [
                {
                    op: "add",
                    id: null,
                    description: "Check the logs",
                    owner: null,
                    status: null,
                    evidence: ["U2"],
                    quote: null,
                },
            ],
            situation: {
                briefing: "Investigating.",
                impact: "Checkout failing",
                impactEvidence: ["U1"],
                impactQuote: "some checkout requests are failing",
                mitigationStatus: null,
                openQuestions: [],
                rootCauseStatus: "unknown",
                rootCauseStatement: null,
                rootCauseEvidence: [],
                rootCauseQuote: null,
            },
        };
        const { proposal, dropped } = toProposal(wire);
        expect(dropped).toBe(2);
        expect(proposal.timeline).toEqual([
            {
                op: "add",
                kind: "observation",
                summary: "Error rate rose to 35",
                speaker: "Sam",
                hypothesisStatus: null,
                evidence: ["U1"],
                quote: null,
            },
        ]);
        expect(proposal.actions[0]).toMatchObject({ op: "add", status: "open" });
        expect(proposal.situation?.impact).toEqual({
            text: "Checkout failing",
            evidence: ["U1"],
            quote: "some checkout requests are failing",
        });
        expect(AnalysisProposalSchema.safeParse(proposal).success).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Live test: makes real, billed API calls. Opt in with
//   RUN_LLM_TESTS=1 npx vitest run src/server/llm/anthropic.test.ts
// ---------------------------------------------------------------------------

const live = Boolean(process.env.ANTHROPIC_API_KEY) && process.env.RUN_LLM_TESTS === "1";

describe.skipIf(!live)("AnthropicProvider (live)", () => {
    // Recorded from a real Recall low-latency transcript: lowercase,
    // unpunctuated, numbers as digits, some words dropped.
    const utterances: Utterance[] = [
        [
            "Jordan (incident commander)",
            "we are investigating the payments api at 1002 we saw the error rate rise to 35 some checkout requests are failing",
        ],
        [
            "Alex",
            "a deployment went out about 20 minutes ago database connection pool exhaustion is a hypothesis but we have not confirmed the cause",
        ],
        [
            "Jordan (incident commander)",
            "alex will inspect the deployment logs let's attempt to roll back the last deploy",
        ],
    ].map(([speaker, text], i) => ({
        id: `U${i + 1}`,
        incidentId: "live",
        seq: i + 1,
        participantId: null,
        speaker,
        text,
        startedAt: new Date(Date.UTC(2026, 2, 4, 10, 2, 14 + i * 12)).toISOString(),
        startOffsetSec: null,
        endOffsetSec: null,
    }));

    // Built lazily: the suite body runs during collection even when skipped,
    // and the SDK client refuses to construct without a key.
    let cached: AnthropicProvider | null = null;
    const getProvider = () => {
        if (!cached) {
            const env = loadEnv();
            cached = new AnthropicProvider({
                apiKey: env.ANTHROPIC_API_KEY ?? "",
                model: env.LLM_MODEL,
            });
        }
        return cached;
    };

    it("passes the health check", async () => {
        expect(await checkLlm(getProvider(), 20_000)).toEqual({ ok: true });
    }, 30_000);

    it("returns a structured proposal the guards can check", async () => {
        const input: AnalyzeInput = {
            incident: {
                id: "live",
                title: "Payments API errors",
                service: "payments-api",
                severity: null,
            },
            timeline: [],
            actions: [],
            situation: null,
            context: [],
            utterances,
            participants: ["Jordan (incident commander)", "Alex"],
        };
        const started = performance.now();
        const provider = getProvider();
        const proposal = await provider.analyze(input);
        const latencyMs = Math.round(performance.now() - started);

        expect(AnalysisProposalSchema.safeParse(proposal).success).toBe(true);
        const result = guardProposal(proposal, {
            utterances,
            timeline: [],
            actions: [],
            situation: null,
        });

        console.log(
            JSON.stringify(
                { model: provider.model, latencyMs, proposal, rejections: result.rejections },
                null,
                2,
            ),
        );

        const ids = new Set(utterances.map((u) => u.id));
        for (const item of [...proposal.timeline, ...proposal.actions]) {
            for (const id of item.evidence) expect(ids.has(id)).toBe(true);
        }
        // Nothing in these three lines confirms a cause.
        expect(result.situation?.rootCause.status ?? "unknown").not.toBe("confirmed");
        expect(proposal.timeline.length).toBeGreaterThan(0);
    }, 90_000);

    it("writes a short postmortem narrative", async () => {
        const narrative = await getProvider().writePostmortemNarrative({
            incident: {
                id: "live",
                title: "Payments API errors",
                service: "payments-api",
                severity: null,
                meetingUrl: null,
                mode: "live",
                state: "completed",
                stateDetail: null,
                botId: null,
                autoCatchup: true,
                analysisMode: "anthropic",
                createdAt: utterances[0].startedAt,
                recordingStartedAt: utterances[0].startedAt,
                endedAt: utterances[2].startedAt,
            },
            timeline: [],
            actions: [],
            situation: null,
            utterances,
        });
        console.log(JSON.stringify({ narrative }, null, 2));
        expect(narrative.summary.length).toBeGreaterThan(0);
        expect(narrative.impact.length).toBeGreaterThan(0);
    }, 90_000);
});
