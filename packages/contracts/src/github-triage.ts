import { z } from "zod";
import { GithubIssue } from "./github";

/** Issue triage classes (§10): `ready` accepts the issue, the rest decline or defer it. */
export const TriageDecision = z.enum([
  "ready",
  "needs_info",
  "unsafe",
  "out_of_scope",
  "duplicate",
]);
export type TriageDecision = z.infer<typeof TriageDecision>;

/** Apply a triage decision: labels, an optional comment, optionally close the issue. */
export const TriageIssueRequest = z.object({
  decision: TriageDecision,
  labels: z.array(z.string().min(1)).max(20).default([]),
  removeLabels: z.array(z.string().min(1)).max(20).default([]),
  comment: z.string().min(1).max(65_000).optional(),
  /** Close the issue (as "not planned" unless the decision is `ready`). */
  close: z.boolean().default(false),
});
export type TriageIssueRequest = z.infer<typeof TriageIssueRequest>;

export const TriageIssueResult = z.object({
  issue: GithubIssue,
  decision: TriageDecision,
  commentUrl: z.url().nullable(),
  closed: z.boolean(),
});
export type TriageIssueResult = z.infer<typeof TriageIssueResult>;
