import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Structured report for a CI failure the builder concludes was not caused by its change,
 * plus persisted per-head rerun state on `FactoryItem`. Stored as JSON fields on the item
 * (never in `nudges`, which accepts only ISO timestamps) so state survives server restarts
 * and infrastructure recoveries without a Drizzle migration.
 */

/** `factory_report_unrelated_ci`: builder reports a CI failure not caused by its change. */
export const FactoryUnrelatedCiReport = z.object({
  failingTest: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe("The failing test or check name from the CI failure"),
  localCheck: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .describe("What you ran locally yourself to check it (command and result)"),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .describe("Why this change cannot reach or cause the failure"),
  checkName: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Optional CI check name, when distinct from failingTest"),
  runUrl: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("Optional link to the failing CI run or job"),
});
export type FactoryUnrelatedCiReport = z.infer<typeof FactoryUnrelatedCiReport>;

/** Compact metadata for a failing CI check (no raw log excerpt). */
export const CiReviseFailure = z.object({
  check: z.string().max(200),
  job: z.string().max(200).nullable().default(null),
  url: z.string().max(500).nullable().default(null),
  failingTests: z.array(z.string().max(300)).max(20).default([]),
  error: z.string().max(500).nullable().default(null),
});
export type CiReviseFailure = z.infer<typeof CiReviseFailure>;

/** Lifecycle of a once-per-head rerun requested after `factory_report_unrelated_ci`. */
export const UnrelatedCiRerunStatus = z.enum([
  "pending_rerun",
  "requesting",
  "running",
  "refused",
  "passed",
  "failed_again",
]);
export type UnrelatedCiRerunStatus = z.infer<typeof UnrelatedCiRerunStatus>;

/** How the rerun was triggered: Actions failed jobs API, or `ci-kick.ts` fallback. */
export const UnrelatedCiRerunMethod = z.enum(["actions_failed_jobs", "ci_kick"]);
export type UnrelatedCiRerunMethod = z.infer<typeof UnrelatedCiRerunMethod>;

/** Persisted per-head state of an unrelated-CI rerun request on a factory item. */
export const UnrelatedCiRerun = z.object({
  status: UnrelatedCiRerunStatus,
  failingTest: z.string().min(1).max(500),
  localCheck: z.string().min(1).max(2_000),
  reason: z.string().min(1).max(2_000),
  firstFailureSummary: z.string().max(1_000),
  firstFailures: z.array(CiReviseFailure).max(10).default([]),
  secondFailureSummary: z.string().max(1_000).nullable().default(null),
  method: UnrelatedCiRerunMethod.nullable().default(null),
  runIds: z.array(z.int().positive()).max(20).default([]),
  refusedReason: z.string().max(500).nullable().default(null),
  /** True once a `pending`/`queued`/`in_progress` CI state was seen after triggering the rerun. */
  sawPending: z.boolean().default(false),
  /** Original head SHA when a `ci_kick` fallback moved the PR onto a new commit. */
  fallbackFromHead: z.string().max(100).nullable().default(null),
  claimedAt: Timestamp,
  requestedAt: Timestamp.nullable().default(null),
  rerunAt: Timestamp.nullable().default(null),
  resolvedAt: Timestamp.nullable().default(null),
});
export type UnrelatedCiRerun = z.infer<typeof UnrelatedCiRerun>;
export type UnrelatedCiRerunInit = z.input<typeof UnrelatedCiRerun>;

/** Build the `CiReviseContext` schema parameterized by `ReviewVerdict` (avoids circular imports). */
export const ciReviseContextSchema = <T extends z.ZodTypeAny>(reviewSchema: T) =>
  z.object({
    headSha: z.string().min(1).max(100),
    round: z.int().positive(),
    ciOnly: z.boolean(),
    failureSummary: z.string().max(1_000),
    failures: z.array(CiReviseFailure).max(10).default([]),
    priorReview: reviewSchema.nullable().default(null),
    startedAt: Timestamp,
    unchangedHeadPromptedAt: Timestamp.nullable().default(null),
  });
