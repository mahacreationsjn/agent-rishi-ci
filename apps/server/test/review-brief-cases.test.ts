import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";

/** The cases for measuring the reviewer's brief (`evals/review-brief/cases.json`) stay usable. */

const Case = z.object({
  id: z.string().min(1),
  pr: z.int().positive(),
  base: z.string().regex(/^[a-f0-9]{40}$/),
  head: z.string().regex(/^[a-f0-9]{40}$/),
  defects: z.array(
    z.object({
      id: z.string().min(1),
      text: z.string().min(1),
      keywords: z.array(z.string().min(1)).min(1),
    }),
  ),
});
const Cases = z.object({ version: z.literal(1), note: z.string(), cases: z.array(Case) });

describe("review brief cases", () => {
  const { cases } = Cases.parse(
    JSON.parse(
      readFileSync(new URL("../../../evals/review-brief/cases.json", import.meta.url), "utf8"),
    ),
  );

  it("has the pull requests of the issue, two of them without a known defect", () => {
    expect(cases.map((c) => c.pr).sort()).toEqual([159, 159, 164, 168, 175, 176]);
    expect(cases.filter((c) => c.defects.length === 0)).toHaveLength(2);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
  });
});
