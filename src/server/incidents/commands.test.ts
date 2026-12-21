import { describe, expect, it } from "vitest";
import { parseCommand } from "./commands";

describe("parseCommand", () => {
    it("ignores messages not addressed to the scribe", () => {
        expect(parseCommand("joining late, reading the catch-up now")).toBeNull();
        expect(parseCommand("email scribe@example.com")).toBeNull();
    });

    it("recognizes the fixed commands", () => {
        expect(parseCommand("@scribe status")).toEqual({ kind: "status" });
        expect(parseCommand("@Scribe: actions?")).toEqual({ kind: "actions" });
        expect(parseCommand("@scribe")).toEqual({ kind: "help" });
    });

    it("treats anything else as a question, capped in length", () => {
        expect(parseCommand("@scribe what has been tried?")).toEqual({
            kind: "question",
            question: "what has been tried?",
        });
        const long = parseCommand(`@scribe ${"x".repeat(2_000)}`);
        expect(long?.kind === "question" && long.question.length).toBe(500);
    });
});
