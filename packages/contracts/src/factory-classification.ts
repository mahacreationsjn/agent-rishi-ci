import { z } from "zod";
import { Timestamp } from "./common";

/** The three pipelines. */
export const WorkType = z.enum(["bug", "feature", "docs"]);
export type WorkType = z.infer<typeof WorkType>;

/** Who decided the type: a GitHub label, the utility model, keywords, the scout or a person. */
export const ClassifiedBy = z.enum([
  "label",
  "model",
  "heuristic",
  "scout",
  "system",
  "user",
  "pm",
]);
export type ClassifiedBy = z.infer<typeof ClassifiedBy>;

export const Confidence = z.enum(["high", "medium", "low"]);
export type Confidence = z.infer<typeof Confidence>;

/** The "Identify type" step's result. */
export const Classification = z.object({
  type: WorkType,
  confidence: Confidence,
  rationale: z.string().max(1_000),
  by: ClassifiedBy,
  at: Timestamp,
});
export type Classification = z.infer<typeof Classification>;

/**
 * Whether the factory may take work on by itself:
 * - `trusted`: an issue by a trusted author (or the account Agent Rishi uses), or work the factory
 *   found itself (the scout, a failed check on the default branch, a revert);
 * - `untrusted`: an issue by anyone else; it is listed as ignored and nothing runs on it;
 * - `admitted`: an untrusted issue let in by you or by the PM at your request. It runs through
 *   the pipeline but is never merged automatically.
 */
export const WorkTrust = z.enum(["trusted", "untrusted", "admitted"]);
export type WorkTrust = z.infer<typeof WorkTrust>;

/** Outcomes of the first step of the bug (reproduce) and feature (analyze) pipelines. */
export const InvestigationOutcome = z.enum([
  "reproduced",
  "not_reproduced",
  "implement",
  "already_done",
  "needs_info",
  "out_of_scope",
]);
export type InvestigationOutcome = z.infer<typeof InvestigationOutcome>;
