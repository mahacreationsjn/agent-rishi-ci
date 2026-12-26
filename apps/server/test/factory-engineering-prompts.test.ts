import type { FactoryItem } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { builderPrompt, NO_LESSONS, reviewerPrompt } from "../src/services/factory/prompts";
import { COMPREHENSION_FIRST } from "../src/services/factory/prompts-work";

/** Understand first, then the smallest complete change (§10.1): off until it is shown to help. */

const item = (over: Partial<FactoryItem>): FactoryItem =>
  ({
    id: "f1",
    title: "Filter the list",
    summary: "Let people filter the list",
    acceptanceCriteria: ["It filters"],
    type: "feature",
    ...over,
  }) as FactoryItem;
const analysed = item({
  investigation: { details: "Add a field" } as FactoryItem["investigation"],
});
const bug = item({ type: "bug", investigation: {} as FactoryItem["investigation"] });
const builder = (i: FactoryItem, guided?: boolean) => builderPrompt(i, "", NO_LESSONS, guided);
const reviewer = (guided?: boolean) =>
  reviewerPrompt(analysed, "", null, null, true, NO_LESSONS, "", guided);

describe("the comprehension-first guidance", () => {
  it("is off by default, and then changes no prompt", () => {
    expect(COMPREHENSION_FIRST).toBe(false);
    for (const i of [item({}), analysed, bug]) expect(builder(i)).toBe(builder(i, false));
    expect(reviewer()).toBe(reviewer(false));
    expect(builder(analysed)).not.toMatch(/every caller/i);
  });

  it("has a builder understand before it chooses the smallest complete change", () => {
    for (const i of [analysed, bug]) {
      const text = builder(i, true);
      const at = (s: string) => {
        expect(text, s).toContain(s);
        return text.indexOf(s);
      };
      expect(at("Understand first")).toBeLessThan(at("smallest complete change"));
      // What a fix at the place a report names misses.
      for (const s of ["every caller", "dependencies", "data", "edge cases", "root cause"]) at(s);
    }
  });

  it("never trades safety or tests for less code", () => {
    const text = builder(analysed, true);
    for (const s of [
      "input validation",
      "error handling",
      "security",
      "data integrity",
      "accessibility",
      "API compatibility",
      "Tests are never needless code",
    ]) {
      expect(text, s).toContain(s);
    }
  });

  it("has the analysis name what the change reaches, what it reuses and what it leaves out", () => {
    const text = builder(item({}), true);
    expect(text).toContain("callers");
    expect(text).toContain("reuse");
    expect(text).toContain("leave out");
    expect(builder(item({}))).not.toContain("leave out");
  });

  it("has a reviewer report needless code without holding the merge for it", () => {
    const text = reviewer(true);
    for (const s of ["outside the diff", "scope creep", "dependencies", "`followUps`"]) {
      expect(text, s).toContain(s);
    }
    expect(text).toMatch(/never request changes only because the code could be shorter/i);
    expect(text).toMatch(/functional, security or regression problem always blocks/i);
  });

  it("leaves documentation work as it was", () => {
    const docs = item({ type: "docs" });
    expect(builder(docs, true)).toBe(builder(docs, false));
  });
});
