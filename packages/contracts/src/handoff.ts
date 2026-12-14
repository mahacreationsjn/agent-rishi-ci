import { z } from "zod";
import { Id } from "./common";

/**
 * Three-tier context model for PM -> subagent handoffs:
 * - `temporary`: current session context plus short-term state.
 * - `short-term`: restart-durable task state and report references (default, measured first).
 * - `long-term`: adds verified project decisions and reusable factory lessons.
 */
export const HandoffTier = z.enum(["temporary", "short-term", "long-term"]);
export type HandoffTier = z.infer<typeof HandoffTier>;

/** Reference to a persisted report, run step, or artifact rather than its full inline payload. */
export const HandoffReportRef = z.strictObject({
  source: z.enum(["planning", "team", "session", "factory"]),
  runId: z.string().min(1),
  reportId: z.string().optional(),
  stepId: z.string().optional(),
  roleId: z.string().optional(),
  version: z.string().optional(),
  summary: z.string(),
  pathOrUrl: z.string().optional(),
});
export type HandoffReportRef = z.infer<typeof HandoffReportRef>;

/** Token and size measurements for a deterministic (zero-model-call) handoff brief. */
export const HandoffMetrics = z.strictObject({
  tier: HandoffTier,
  briefChars: z.int().nonnegative(),
  estimatedTokens: z.int().nonnegative(),
  baselineChars: z.int().nonnegative(),
  savedChars: z.int().nonnegative(),
  savedPercent: z.number().min(0).max(100),
  reportRefsCount: z.int().nonnegative(),
  modelCalls: z.literal(0),
});
export type HandoffMetrics = z.infer<typeof HandoffMetrics>;

export const HandoffSections = z.strictObject({
  whatToDo: z.string(),
  rules: z.string(),
  lastVerified: z.string(),
  doneCriteria: z.string(),
  evidence: z.string(),
});
export type HandoffSections = z.infer<typeof HandoffSections>;

/** Longest task line of a handoff brief. */
export const HANDOFF_TASK_MAX = 2_000;

/** Input to assemble a low-token handoff brief from persisted Rishi reports and run state. */
export const BuildHandoffRequest = z.strictObject({
  projectId: Id,
  tier: HandoffTier.default("short-term"),
  task: z.string().trim().min(1).max(HANDOFF_TASK_MAX),
  workKey: z.string().trim().min(1).max(200).optional(),
  scope: z
    .object({ paths: z.array(z.string()).optional(), area: z.string().optional() })
    .optional(),
  planningRunId: Id.optional(),
  teamRunId: Id.optional(),
  sourceSessionId: Id.optional(),
  factoryItemId: Id.optional(),
  rules: z.array(z.string().trim().min(1).max(400)).max(20).optional(),
  doneCriteria: z.array(z.string().trim().min(1).max(400)).max(20).optional(),
  /** Ephemeral context from the current session (included only when `tier === "temporary"`). */
  temporaryContext: z.string().trim().max(2_000).optional(),
  /** Include verified project decisions & reusable lessons (auto-true for `long-term`). */
  includeLongTerm: z.boolean().optional(),
});
export type BuildHandoffRequest = z.input<typeof BuildHandoffRequest>;

export const BuildHandoffResponse = z.strictObject({
  brief: z.string(),
  sections: HandoffSections,
  metrics: HandoffMetrics,
  refs: z.array(HandoffReportRef),
});
export type BuildHandoffResponse = z.infer<typeof BuildHandoffResponse>;
