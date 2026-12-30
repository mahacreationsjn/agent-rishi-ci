import { z } from "zod";

/** What a report claims and where that comes from: a place in the project or a web address. */
export const Citation = z.strictObject({
  claim: z.string().trim().min(1).max(2_000),
  ref: z.string().trim().min(1).max(500).describe("src/a.ts:10-20 or https://example.com/page"),
});
export type Citation = z.infer<typeof Citation>;
export const MAX_CITATIONS = 100;

/**
 * What Agent Rishi found when it compared a citation with its session (never the model's word):
 * `opened`: the session read that file or those lines, or fetched that page;
 * `not_opened`: it didn't, though the place may well exist;
 * `not_found`: the project has no such file or line.
 */
export const EvidenceMark = z.enum(["opened", "not_opened", "not_found"]);
export type EvidenceMark = z.infer<typeof EvidenceMark>;
export const CheckedCitation = Citation.extend({ mark: EvidenceMark });
export type CheckedCitation = z.infer<typeof CheckedCitation>;

/** Web pages a role must have opened, and hosts one of them each must be from. */
export const WebEvidence = z.strictObject({
  min: z.int().min(1).max(50),
  hosts: z
    .array(
      z
        .string()
        .regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/, "Name a host: github.com"),
    )
    .max(20)
    .default([]),
});
