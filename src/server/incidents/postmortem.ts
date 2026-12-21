import { z } from "zod";
import type {
    ActionItem,
    Incident,
    Postmortem,
    Situation,
    TimelineEntry,
} from "../../shared/domain";
import { isoNow } from "../lib/clock";
import { LlmError, type PostmortemNarrative } from "../llm/provider";
import { LifecycleError } from "./lifecycle";
import type { WorkflowDeps } from "./ports";

/**
 * Writes a postmortem draft from the stored incident record.
 *
 * Most of the document is rendered directly from stored rows that already
 * passed the guards: chronology, mitigations, root cause, actions. Only the
 * Summary and Impact paragraphs come from a model, and the document says so.
 * If that call fails, those sections fall back to the stored situation and
 * the document says that too.
 *
 * The draft never declares the incident resolved on its own. A meeting ending
 * only means capture stopped.
 */

export interface PostmortemStatus {
    complete: boolean;
    incompleteReason: string | null;
    /**
     * The latest revision when this generation started (null if none). The
     * draft is discarded if a person saves an edit after it.
     */
    startedFromRevision: number | null;
}

const NarrativeSchema = z.object({
    summary: z.string().trim().min(1),
    impact: z.string().trim().min(1),
});

const MAX_NARRATIVE_CHARS = 3000;

export async function generatePostmortem(
    deps: WorkflowDeps,
    incidentId: string,
    status: PostmortemStatus,
): Promise<Postmortem | null> {
    const { store, bus } = deps;
    const incident = store.getIncident(incidentId);
    if (!incident) {
        throw new Error(`Unknown incident ${incidentId}`);
    }
    const runtime = deps.runtimes.get(incidentId);
    const provider = runtime.postmortemLlm ?? runtime.llm;

    // Read the record and its revision together, before the model call, so
    // the saved revision describes exactly what the document was built from.
    const analysis = store.getAnalysisStatus(incidentId);
    const timeline = store.listTimeline(incidentId);
    const actions = store.listActions(incidentId);
    const situation = store.getSituation(incidentId);
    const utterances = store.listUtterances(incidentId);

    let narrative: PostmortemNarrative | null = null;
    let narrativeNote: string | null = null;
    let narrativeFailure: string | null = null;
    if (!provider) {
        narrativeNote =
            "No model is configured (transcript-only mode), so Summary and Impact are taken from the stored situation.";
    } else {
        try {
            const raw = await provider.writePostmortemNarrative({
                incident,
                timeline,
                actions,
                situation,
                utterances,
            });
            const parsed = NarrativeSchema.parse(raw);
            narrative = {
                summary: parsed.summary.slice(0, MAX_NARRATIVE_CHARS),
                impact: parsed.impact.slice(0, MAX_NARRATIVE_CHARS),
            };
        } catch (error) {
            narrativeFailure =
                error instanceof LlmError ? error.message : "invalid narrative output";
            narrativeNote = `The narrative model failed (${narrativeFailure}), so Summary and Impact are taken from the stored situation.`;
        }
    }

    // The model call can take a while, and the incident may be deleted meanwhile.
    if (!store.getIncident(incidentId)) {
        throw new LifecycleError("not_found", "The incident was deleted.");
    }
    if (narrativeFailure) {
        const item = store.addActivity({
            incidentId,
            level: "warn",
            source: "llm",
            message: `Postmortem narrative failed: ${narrativeFailure}. Used the stored situation instead.`,
        });
        bus.publish(incidentId, { type: "activity", item });
    }

    const generatedAt = isoNow(runtime.scheduler);
    const model = narrative && provider ? provider.model : "none";
    const markdown = renderPostmortemMarkdown({
        incident,
        timeline,
        actions,
        situation,
        narrative,
        narrativeModel: narrative ? model : null,
        narrativeNote,
        complete: status.complete,
        incompleteReason: status.incompleteReason,
        analysisRevision: analysis.revision,
        coversThroughSeq: analysis.lastSeq,
        generatedAt,
    });

    // A person's edit always wins over a model's draft: if someone saved an
    // edit while this draft was being written, it is discarded (null).
    const saved = store.savePostmortemUnlessEdited(
        {
            incidentId,
            markdown,
            coversThroughSeq: analysis.lastSeq,
            analysisRevision: analysis.revision,
            complete: status.complete,
            incompleteReason: status.complete ? null : status.incompleteReason,
            stale: false,
            model,
            generatedAt,
        },
        status.startedFromRevision,
    );
    if (!saved) return null;
    bus.publish(incidentId, { type: "postmortem", postmortem: saved });
    deps.hooks?.postmortemSaved(incidentId, saved);
    return saved;
}

// ---------------------------------------------------------------------------
// Rendering (pure)
// ---------------------------------------------------------------------------

export interface PostmortemRenderInput {
    incident: Incident;
    timeline: TimelineEntry[];
    actions: ActionItem[];
    situation: Situation | null;
    /** null when no model narrative is available. */
    narrative: PostmortemNarrative | null;
    narrativeModel: string | null;
    /** Why the narrative is missing, shown in the document. */
    narrativeNote: string | null;
    complete: boolean;
    incompleteReason: string | null;
    analysisRevision: number;
    coversThroughSeq: number;
    generatedAt: string;
}

/**
 * Transcript and model text can contain Markdown syntax. Escaping it keeps a
 * participant's words from turning into links, headings or emphasis.
 */
export function escapeMarkdown(text: string): string {
    return text
        .replace(/\s+/g, " ")
        .trim()
        .replace(/([\\`*_[\]{}<>#|!~])/g, "\\$1");
}

function time(iso: string): string {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
        ? "unknown time"
        : `${date.toISOString().slice(11, 19)} UTC`;
}

function dateTime(iso: string | null): string {
    if (!iso) {
        return "unknown";
    }
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
        ? "unknown"
        : `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 19)} UTC`;
}

function evidence(ids: string[]): string {
    return ids.length > 0 ? `evidence: ${ids.join(", ")}` : "no evidence";
}

function quoteLine(quote: string | null): string | null {
    return quote ? `  > "${escapeMarkdown(quote)}"` : null;
}

function kindLabel(entry: TimelineEntry): string {
    const label = entry.kind.replace(/_/g, " ");
    return entry.hypothesisStatus
        ? `${label} (${entry.hypothesisStatus.replace(/_/g, " ")})`
        : label;
}

function byTime(a: TimelineEntry, b: TimelineEntry): number {
    if (a.occurredAt !== b.occurredAt) {
        return a.occurredAt < b.occurredAt ? -1 : 1;
    }
    return Number.parseInt(a.id.slice(1), 10) - Number.parseInt(b.id.slice(1), 10);
}

export function renderPostmortemMarkdown(input: PostmortemRenderInput): string {
    const { incident, situation } = input;
    const current = input.timeline.filter((entry) => entry.supersededBy === null).sort(byTime);
    const supersededCount = input.timeline.length - current.length;
    const lines: string[] = [];
    const push = (...more: (string | null)[]) => {
        for (const line of more) {
            if (line !== null) {
                lines.push(line);
            }
        }
    };

    push(
        `# Postmortem: ${escapeMarkdown(incident.title)}`,
        "",
        "> **Draft for human review.** Generated automatically from a live call transcript. Every timeline entry cites the utterances it came from; check them before relying on this document.",
        "",
        `- **Service:** ${incident.service ? escapeMarkdown(incident.service) : "Not specified"}`,
        `- **Severity (as entered):** ${incident.severity ?? "Not specified"}`,
        `- **Capture:** ${dateTime(incident.recordingStartedAt)} to ${incident.endedAt ? dateTime(incident.endedAt) : "still capturing or unknown"}`,
        `- **Draft status:** ${input.complete ? "Built from the full captured transcript" : `Incomplete. ${escapeMarkdown(input.incompleteReason ?? "Capture or analysis had not finished.")}`}`,
        "",
    );

    // Summary and impact: model narrative, or the stored situation.
    push("## Summary", "");
    if (input.narrative) {
        push(
            escapeMarkdown(input.narrative.summary),
            "",
            `_Written by ${escapeMarkdown(input.narrativeModel ?? "a model")} from the record below. Unlike the sections that follow, it is not checked against transcript quotes._`,
        );
    } else {
        push(situation ? escapeMarkdown(situation.briefing) : "No situation summary was recorded.");
        push("", `_${escapeMarkdown(input.narrativeNote ?? "No model narrative is available.")}_`);
    }
    push("", "## Impact", "");
    if (input.narrative) {
        push(escapeMarkdown(input.narrative.impact));
    } else {
        push(situation?.impact ? escapeMarkdown(situation.impact) : "Not established on the call.");
    }

    push("", "## Chronology", "");
    if (current.length === 0) {
        push("No timeline entries were recorded.");
    }
    for (const entry of current) {
        push(
            `- **${time(entry.occurredAt)}** · ${kindLabel(entry)} · ${entry.speaker ? escapeMarkdown(entry.speaker) : "unknown speaker"}: ${escapeMarkdown(entry.summary)} (${entry.id}; ${evidence(entry.evidence)})`,
            quoteLine(entry.quote),
        );
    }

    push("", "## Mitigations", "");
    const attempts = current.filter((entry) => entry.kind === "mitigation_attempt");
    const results = current.filter((entry) => entry.kind === "mitigation_result");
    if (attempts.length === 0 && results.length === 0) {
        push("No mitigation was recorded on the call.");
    }
    for (const entry of attempts) {
        push(
            `- **Attempt** at ${time(entry.occurredAt)}: ${escapeMarkdown(entry.summary)} (${evidence(entry.evidence)})`,
            quoteLine(entry.quote),
        );
    }
    for (const entry of results) {
        push(
            `- **Reported result** at ${time(entry.occurredAt)}: ${escapeMarkdown(entry.summary)} (${evidence(entry.evidence)})`,
            quoteLine(entry.quote),
        );
    }
    if (attempts.length > 0 && results.length === 0) {
        push("", "No result of these mitigations was reported on the call.");
    }

    push("", "## Root cause", "");
    const root = situation?.rootCause;
    if (root?.status === "confirmed" && root.statement) {
        push(
            `Confirmed on the call: ${escapeMarkdown(root.statement)} (${evidence(root.evidence)})`,
            root.quote ? `\n> "${escapeMarkdown(root.quote)}"` : null,
        );
    } else if (root?.status === "suspected" && root.statement) {
        push(
            `Unknown. Suspected, not confirmed on the call: ${escapeMarkdown(root.statement)} (${evidence(root.evidence)})`,
            root.quote ? `\n> "${escapeMarkdown(root.quote)}"` : null,
        );
    } else {
        push("Unknown. The call did not establish a root cause.");
    }

    push("", "## Follow-up actions", "");
    if (input.actions.length === 0) {
        push("No action items were recorded.");
    }
    for (const action of input.actions) {
        push(
            `- [${action.status === "done" ? "x" : " "}] ${escapeMarkdown(action.description)} | Owner: ${action.owner ? escapeMarkdown(action.owner) : "Unassigned"} | ${action.status.replace(/_/g, " ")} (${action.id}; ${evidence(action.evidence)})`,
        );
    }

    push("", "## Open questions", "");
    const questions = situation?.openQuestions ?? [];
    if (questions.length === 0) {
        push("None recorded.");
    }
    for (const question of questions) {
        push(`- ${escapeMarkdown(question)}`);
    }

    push(
        "",
        "## Capture notes",
        "",
        input.complete
            ? "- This draft covers the full captured transcript."
            : `- This draft is incomplete: ${escapeMarkdown(input.incompleteReason ?? "capture or analysis had not finished")}.`,
        "- A meeting ending does not mean the incident is resolved. Confirm the incident's actual state before closing it.",
        "- The transcript is machine-generated in real time (lowercase, unpunctuated, some words dropped). Quotes are reproduced as transcribed.",
        "- Claims were checked automatically against the cited utterances. Those checks reduce and expose errors; they do not prove the record is correct.",
        supersededCount > 0
            ? `- ${supersededCount} superseded timeline entr${supersededCount === 1 ? "y is" : "ies are"} kept in the record but omitted from the chronology.`
            : null,
        `- Analysis revision ${input.analysisRevision}, covering transcript through utterance seq ${input.coversThroughSeq}. Generated ${dateTime(input.generatedAt)}.`,
        "",
    );

    return lines.join("\n");
}
