import { describe, expect, it } from "vitest";
import type { IncidentSnapshot, ReconciliationSummary } from "../../shared/api";
import { applyStreamEvent } from "./applyStreamEvent";

describe("applyStreamEvent", () => {
    it("keeps the latest reconciliation summary on the snapshot", () => {
        const snapshot = { reconciliation: null } as unknown as IncidentSnapshot;
        const reconciliation: ReconciliationSummary = {
            status: "running",
            capturedLive: 3,
            storedTranscript: null,
            recovered: 0,
            possibleDuplicates: 0,
            rebuilt: false,
            reason: null,
            finishedAt: null,
        };
        const next = applyStreamEvent(snapshot, { type: "reconciliation", reconciliation });
        expect(next.reconciliation).toEqual(reconciliation);
    });
});
