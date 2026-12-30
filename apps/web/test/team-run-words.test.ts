import { describe, expect, it } from "vitest";
import { reportModelText, teamRunReason } from "@/components/project/team-run-words";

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

  it("never shows a model that was only asked for as one that answered", () => {
    const model = { source: "Sarvam AI", asked: "m", answered: [], proof: "asked" as const };
    expect(reportModelText(model)).toBe("m (as asked for)");
    expect(reportModelText({ ...model, answered: ["m-1"], proof: "answer" })).toBe(
      "m-1 (named by the API)",
    );
    expect(reportModelText({ ...model, asked: null })).toBe("default model (as asked for)");
  });
});
