import { describe, expect, it } from "vitest";
import {
  citationsText,
  reportContextText,
  reportModelText,
  teamRunReason,
} from "@/components/project/team-run-words";

describe("a team run in the Planning tab", () => {
  it("says what it waits for, with the models' names", () => {
    const says = (reason: string | null) => teamRunReason({ reason });
    expect(says(null)).toBeNull();
    expect(says("no_eligible_model")).toBeNull();
    expect(says("Declared team limit reached")).toBe("Declared team limit reached");
    expect(says("other_model_answered:sarvam-105b:sarvam-30b,x")).toBe(
      "The role is meant for sarvam-105b, but sarvam-30b, x answered. Its report wasn't used.",
    );
    expect(says("model_not_proven:sarvam-105b")).toContain("proof that sarvam-105b answered");
    expect(says("exact_model_unavailable:Sarvam AI (sarvam-105b): it is at its limit")).toContain(
      "can't run now: Sarvam AI (sarvam-105b): it is at its limit",
    );
  });

  it("says how big an input was and what it was made of", () => {
    const says = (reason: string) => teamRunReason({ reason });
    expect(says("input_too_large:73924:64000:r1=30100,r2-critique=43000")).toBe(
      "Nothing was sent: the role's input is about 73,924 tokens, and its model has room for 64,000 beside its own work. Its inputs: r1 30,100, r2-critique 43,000.",
    );
    expect(says("input_too_large:73924:64000:")).toMatch(/own work\.$/);
    expect(says("input_lost")).toContain("didn't fit its model");
    const context = { tokens: 5, window: 10, compacted: "no" as const };
    expect(reportContextText(context)).toBeNull();
    expect(reportContextText({ ...context, window: null, compacted: "reading" })).toBe(
      "input size not checked, compacted while reading",
    );
  });

  it("says how much of what a report cites was opened", () => {
    const cited = (mark: "opened" | "not_opened") => ({ claim: "C", ref: "a.ts:1", mark });
    expect(citationsText({ notes: "N" })).toBeNull();
    expect(citationsText({ findings: [cited("opened"), cited("not_opened")], notes: "N" })).toBe(
      "1 of 2 citations opened",
    );
    expect(teamRunReason({ reason: "evidence_not_opened" })).toContain("hadn't opened");
  });

  it("never shows a model that was only asked for as one that answered", () => {
    const model = { source: "Sarvam AI", asked: "m", answered: [], proof: "asked" as const };
    expect(reportModelText(model)).toBe("m (as asked for)");
    expect(reportModelText({ ...model, answered: ["m-1"], proof: "answer" })).toBe(
      "m-1 (named by the API)",
    );
    expect(reportModelText({ ...model, asked: null })).toBe("default model (as asked for)");
  });

  it("says why a run whose background was lost can't go on", () => {
    expect(teamRunReason({ reason: "background_changed" })).toMatch(/Start the team again/);
  });
});
