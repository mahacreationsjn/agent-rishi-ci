import { describe, expect, it } from "vitest";
import { boundVerdict, ReviewVerdict, ReviewVerdictSubmission } from "../src";

/** What an approval shows (§10.1): proof per rule, answers to comments, the risk decided. */

const base = {
  verdict: "approve",
  summary: "Fine.",
  criteria: [{ criterion: "It filters", met: true }],
  vision: { aligned: true },
  tests: { adequate: true },
  security: { concerns: [] },
};

describe("the proof in a verdict", () => {
  it("parses a verdict stored before it existed", () => {
    const parsed = ReviewVerdict.parse(base);
    expect(parsed.rules).toBeUndefined();
    expect(parsed.comments).toBeUndefined();
  });

  it("round-trips rules, answers and risk", () => {
    const full = {
      ...base,
      rules: [
        { rule: "It filters", criterion: 1, how: "test", evidence: "filter.test.ts" },
        {
          rule: "No change when empty",
          how: "command",
          evidence: "ran it: exit 0",
          tried: "empty",
        },
      ],
      comments: [{ id: "c1", answer: "wrong", note: "the code does it" }],
      risk: { tier: "risky", areas: ["money", "time"] },
    };
    expect(ReviewVerdict.parse(JSON.parse(JSON.stringify(full)))).toMatchObject(full);
    expect(ReviewVerdictSubmission.safeParse(full).success).toBe(true);
  });

  it("refuses a rule without evidence or with an unknown way of checking", () => {
    const rule = (over: object) => ({
      ...base,
      rules: [{ rule: "r", how: "test", evidence: "e", ...over }],
    });
    expect(ReviewVerdict.safeParse(rule({ evidence: "" })).success).toBe(false);
    expect(ReviewVerdict.safeParse(rule({ how: "trust_me" })).success).toBe(false);
  });

  it("stores at most 60 entries of each, with their texts cut", () => {
    const long = "x".repeat(5_000);
    const bounded = boundVerdict(
      ReviewVerdict.parse({
        ...base,
        rules: Array.from({ length: 80 }, () => ({ rule: long, how: "test", evidence: long })),
        comments: Array.from({ length: 70 }, (_, i) => ({
          id: `c${i}`,
          answer: "fixed",
          note: long,
        })),
      }),
    );
    expect(bounded.rules).toHaveLength(60);
    expect(bounded.rules?.[0]?.evidence.length).toBeLessThanOrEqual(2_000);
    expect(bounded.comments).toHaveLength(60);
    expect(bounded.comments?.[0]?.note?.length).toBeLessThanOrEqual(2_000);
  });
});
