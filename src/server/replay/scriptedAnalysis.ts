import type { ScriptedLine } from "../llm/mock";

/**
 * What the mock model "says" about each line of the simulated incident, so the
 * replay reads like real model output instead of echoing the transcript.
 *
 * These are still only proposals: they go through the same safeguards as real
 * model output (evidence must exist, quotes must appear in the cited line,
 * hedged root causes stay unconfirmed, owners need explicit assignment).
 * Each `text` must match a line in scenario.ts exactly.
 */

const L = {
    report: "we are investigating elevated errors on the payments api starting at 1002 the checkout error rate rose to 35 percent and some checkout requests are failing",
    latency:
        "i see the same thing in the dashboards p99 latency on the payments service is up to 4 seconds",
    deploy: "a deployment of payments api version 2.14 went out about 20 minutes ago",
    hypothesis:
        "database connection pool exhaustion is a hypothesis but we have not confirmed the cause",
    assignMetrics: "alex will check the database connection metrics",
    pool: "connection pool usage is at 98 percent on the primary database",
    rollback: "let's roll back the last deploy to version 2.13 i will start the rollback now",
    statusPage: "this is priya i will take the customer status page update",
    rollbackDone: "the rollback to version 2.13 is complete",
    recovered:
        "the error rate is back to normal in our monitoring and checkout requests are succeeding again",
    wrapUp: "we still have not established the root cause alex will review the deployment logs and document the findings",
} as const;

const impact = {
    text: "Checkout error rate rose to about 35%; some checkout requests failing",
    quote: "checkout error rate rose to 35 percent and some checkout requests are failing",
    lineText: L.report,
};

const suspectedPool = {
    status: "suspected" as const,
    statement: "Database connection pool exhaustion",
    quote: "database connection pool exhaustion is a hypothesis",
    lineText: L.hypothesis,
};

export const SCRIPTED_ANALYSIS: ScriptedLine[] = [
    {
        text: L.report,
        timeline: {
            kind: "observation",
            summary: "Checkout error rate on the payments API rose to 35% starting at 10:02",
            quote: "checkout error rate rose to 35 percent",
        },
        situation: {
            briefing:
                "Elevated errors on the payments API since 10:02. About 35% of checkout requests are failing. Investigation is under way.",
            mitigationStatus: null,
            openQuestions: ["What changed around 10:02?"],
            impact,
        },
    },
    {
        text: L.latency,
        timeline: {
            kind: "observation",
            summary: "p99 latency on the payments service is up to 4 seconds",
            quote: "p99 latency on the payments service is up to 4 seconds",
        },
    },
    {
        text: L.deploy,
        timeline: {
            kind: "observation",
            summary: "Payments API version 2.14 was deployed about 20 minutes before the call",
            quote: "version 2.14 went out about 20 minutes ago",
        },
        situation: {
            briefing:
                "Elevated errors on the payments API since 10:02, with about 35% of checkouts failing. Version 2.14 was deployed shortly before.",
            mitigationStatus: null,
            openQuestions: ["Is the 2.14 deploy related?"],
            impact,
        },
    },
    {
        text: L.hypothesis,
        timeline: {
            kind: "hypothesis",
            summary: "Database connection pool exhaustion may be the cause (not confirmed)",
            quote: "database connection pool exhaustion is a hypothesis",
        },
        situation: {
            briefing:
                "About 35% of checkouts on the payments API have been failing since 10:02, shortly after the 2.14 deploy. Connection pool exhaustion is a working hypothesis, not confirmed.",
            mitigationStatus: null,
            openQuestions: [
                "Is the database connection pool exhausted?",
                "Is the 2.14 deploy related?",
            ],
            impact,
            rootCause: suspectedPool,
        },
    },
    {
        text: L.assignMetrics,
        action: {
            description: "Check the database connection metrics",
            owner: "Alex Kim",
            quote: "alex will check the database connection metrics",
        },
    },
    {
        text: L.pool,
        timeline: {
            kind: "observation",
            summary: "Connection pool usage is at 98% on the primary database",
            quote: "connection pool usage is at 98 percent on the primary database",
        },
    },
    {
        text: L.rollback,
        timeline: {
            kind: "mitigation_attempt",
            summary: "Rolling back the last deploy to version 2.13",
            quote: "roll back the last deploy to version 2.13",
        },
        action: {
            description: "Roll back the payments API to version 2.13",
            owner: "Jordan Lee",
            quote: "i will start the rollback now",
        },
        situation: {
            briefing:
                "About 35% of checkouts on the payments API have been failing since 10:02, shortly after the 2.14 deploy. Pool usage on the primary database is at 98%. A rollback to 2.13 is in progress.",
            mitigationStatus: "Rollback to 2.13 in progress",
            openQuestions: ["Will the rollback restore checkouts?", "Is the 2.14 deploy related?"],
            impact,
            rootCause: suspectedPool,
        },
    },
    {
        text: L.statusPage,
        action: {
            description: "Update the customer status page",
            owner: "Priya Shah",
            quote: "i will take the customer status page update",
        },
    },
    {
        text: L.rollbackDone,
        timeline: {
            kind: "mitigation_result",
            summary: "Rollback to version 2.13 completed",
            quote: "the rollback to version 2.13 is complete",
        },
    },
    {
        text: L.recovered,
        timeline: {
            kind: "mitigation_result",
            summary: "Error rate reported back to normal after the rollback; checkouts succeeding",
            quote: "the error rate is back to normal in our monitoring",
        },
        situation: {
            briefing:
                "Checkout errors on the payments API (about 35% from 10:02) recovered after rolling back to 2.13. Root cause is not confirmed; connection pool exhaustion is the leading hypothesis.",
            mitigationStatus: "Rolled back to 2.13; error rate reported back to normal",
            openQuestions: [
                "What is the root cause?",
                "Did the 2.14 deploy exhaust the connection pool?",
            ],
            impact,
            rootCause: suspectedPool,
        },
    },
    {
        text: L.wrapUp,
        action: {
            description: "Review the deployment logs and document the findings",
            owner: "Alex Kim",
            quote: "alex will review the deployment logs and document the findings",
        },
    },
];
