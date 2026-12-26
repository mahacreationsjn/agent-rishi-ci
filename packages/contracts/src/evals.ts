import { z } from "zod";

/**
 * Golden tasks (docs/evals.md): real changes from this repository's history, given to an agent
 * at their base commit and graded by checks, to measure a prompt, model or memory change.
 */

export const GoldenTaskCategory = z.enum([
  "bugfix",
  "feature",
  "refactor",
  "cross_platform",
  "security",
  "test_writing",
]);
export type GoldenTaskCategory = z.infer<typeof GoldenTaskCategory>;

export const GoldenTaskComplexity = z.enum(["low", "standard", "high"]);
export type GoldenTaskComplexity = z.infer<typeof GoldenTaskComplexity>;

export const GoldenTaskTokens = z.strictObject({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cacheReadTokens: z.number().int().min(0).default(0),
  cacheWriteTokens: z.number().int().min(0).default(0),
});
export type GoldenTaskTokens = z.infer<typeof GoldenTaskTokens>;

export const GoldenGradingCheck = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(["vitest", "typecheck", "lint", "file_exists", "symbol_check"]),
  target: z.string().min(1),
  description: z.string().min(1),
});
export type GoldenGradingCheck = z.infer<typeof GoldenGradingCheck>;

export const GoldenTask = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{2,63}$/),
  title: z.string().min(1),
  category: GoldenTaskCategory,
  complexity: GoldenTaskComplexity,
  baseCommit: z.string().regex(/^[a-f0-9]{7,40}$/i),
  /** The commit that did the work: every check passes there, and at least one fails at the base. */
  referenceCommit: z.string().regex(/^[a-f0-9]{7,40}$/i),
  prompt: z.string().min(1),
  targetFiles: z.array(z.string().min(1)).min(1),
  gradingChecks: z.array(GoldenGradingCheck).min(1),
  /**
   * An open-ended task, written for the evals rather than taken from the history: its answer and
   * hidden tests are files beside the dataset, and `referenceCommit` is its base commit.
   */
  open: z
    .strictObject({
      /** A patch that does the work. */
      answer: z.string().min(1),
      /** Each hidden test's path in the project, and the file that holds it. */
      tests: z.record(z.string().min(1), z.string().min(1)),
    })
    .optional(),
});
export type GoldenTask = z.infer<typeof GoldenTask>;

export const GoldenTaskDataset = z.strictObject({
  version: z.literal(1),
  tasks: z.array(GoldenTask).min(1),
});
export type GoldenTaskDataset = z.infer<typeof GoldenTaskDataset>;

/** What agents are given to remember in the memory's eval gate (docs/evals.md). */
export const GoldenMemory = z.strictObject({
  version: z.literal(1),
  entries: z
    .array(
      z.strictObject({
        /** Who it stands for: the user, or a builder whose suggestion the user approved. */
        from: z.enum(["user", "builder"]),
        text: z.string().min(1).max(300),
      }),
    )
    .min(1),
});
export type GoldenMemory = z.infer<typeof GoldenMemory>;

export const EvalTaskRunResult = z.strictObject({
  taskId: z.string().min(1),
  passed: z.boolean(),
  reviseRounds: z.number().int().min(0),
  slopFindings: z.number().int().min(0),
  tokens: GoldenTaskTokens,
  costUsd: z.number().min(0),
  cacheHitRate: z.number().min(0).max(1),
  durationMs: z.number().min(0),
  variant: z.string().min(1),
  checksPassed: z.number().int().min(0).optional(),
  checksTotal: z.number().int().min(0).optional(),
  error: z.string().nullable().default(null),
});
export type EvalTaskRunResult = z.infer<typeof EvalTaskRunResult>;

export const EvalAggregateMetrics = z.strictObject({
  totalTasks: z.number().int().min(0),
  passedTasks: z.number().int().min(0),
  passRate: z.number().min(0).max(1),
  totalCostUsd: z.number().min(0),
  costPerSuccessfulTaskUsd: z.number().min(0).nullable(),
  avgReviseRounds: z.number().min(0),
  avgSlopFindings: z.number().min(0),
  overallCacheHitRate: z.number().min(0).max(1),
  totalDurationMs: z.number().min(0),
});
export type EvalAggregateMetrics = z.infer<typeof EvalAggregateMetrics>;

export const EvalComparisonReport = z.strictObject({
  baselineVariant: z.string().min(1),
  candidateVariant: z.string().min(1),
  baseline: EvalAggregateMetrics,
  candidate: EvalAggregateMetrics,
  passRateDelta: z.number(),
  costPerSuccessDeltaUsd: z.number().nullable(),
  costDeltaPct: z.number().nullable(),
  reviseRoundsDelta: z.number(),
  slopFindingsDelta: z.number(),
  cacheHitDelta: z.number(),
  gatePassed: z.boolean(),
  summary: z.string(),
});
export type EvalComparisonReport = z.infer<typeof EvalComparisonReport>;

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

/** Prompt cache hit ratio (`cacheRead / (input + cacheRead)`), 0 when no input tokens exist. */
export function computeCacheHitRate(tokens: GoldenTaskTokens): number {
  const denom = tokens.inputTokens + tokens.cacheReadTokens;
  if (denom <= 0) return 0;
  return round4(tokens.cacheReadTokens / denom);
}

/** Aggregate per-task eval runs into pass rate, cost per successful task, revise, slop, and cache metrics. */
export function summarizeEvalRuns(runs: readonly EvalTaskRunResult[]): EvalAggregateMetrics {
  const totalTasks = runs.length;
  if (totalTasks === 0) {
    return {
      totalTasks: 0,
      passedTasks: 0,
      passRate: 0,
      totalCostUsd: 0,
      costPerSuccessfulTaskUsd: null,
      avgReviseRounds: 0,
      avgSlopFindings: 0,
      overallCacheHitRate: 0,
      totalDurationMs: 0,
    };
  }
  const passedTasks = runs.filter((r) => r.passed).length;
  const totalCostUsd = round6(runs.reduce((s, r) => s + r.costUsd, 0));
  const inputSum = runs.reduce((s, r) => s + r.tokens.inputTokens, 0);
  const cacheReadSum = runs.reduce((s, r) => s + r.tokens.cacheReadTokens, 0);
  const denom = inputSum + cacheReadSum;
  return {
    totalTasks,
    passedTasks,
    passRate: round4(passedTasks / totalTasks),
    totalCostUsd,
    costPerSuccessfulTaskUsd: passedTasks > 0 ? round6(totalCostUsd / passedTasks) : null,
    avgReviseRounds: round4(runs.reduce((s, r) => s + r.reviseRounds, 0) / totalTasks),
    avgSlopFindings: round4(runs.reduce((s, r) => s + r.slopFindings, 0) / totalTasks),
    overallCacheHitRate: denom > 0 ? round4(cacheReadSum / denom) : 0,
    totalDurationMs: runs.reduce((s, r) => s + r.durationMs, 0),
  };
}

/**
 * Compare a candidate variant (e.g. prompt/model/memory change) against baseline eval runs.
 * Gate passes when candidate pass rate does not drop beyond `maxPassRateDrop` (default 0).
 */
export function compareEvalRuns(
  baselineRuns: readonly EvalTaskRunResult[],
  candidateRuns: readonly EvalTaskRunResult[],
  opts: { maxPassRateDrop?: number } = {},
): EvalComparisonReport {
  const baseline = summarizeEvalRuns(baselineRuns);
  const candidate = summarizeEvalRuns(candidateRuns);
  const maxDrop = opts.maxPassRateDrop ?? 0;
  const passRateDelta = round4(candidate.passRate - baseline.passRate);
  const costPerSuccessDeltaUsd =
    baseline.costPerSuccessfulTaskUsd !== null && candidate.costPerSuccessfulTaskUsd !== null
      ? round6(candidate.costPerSuccessfulTaskUsd - baseline.costPerSuccessfulTaskUsd)
      : null;
  const costDeltaPct =
    baseline.costPerSuccessfulTaskUsd !== null &&
    baseline.costPerSuccessfulTaskUsd > 0 &&
    costPerSuccessDeltaUsd !== null
      ? round4((costPerSuccessDeltaUsd / baseline.costPerSuccessfulTaskUsd) * 100)
      : null;
  const reviseRoundsDelta = round4(candidate.avgReviseRounds - baseline.avgReviseRounds);
  const slopFindingsDelta = round4(candidate.avgSlopFindings - baseline.avgSlopFindings);
  const cacheHitDelta = round4(candidate.overallCacheHitRate - baseline.overallCacheHitRate);
  const gatePassed = candidate.totalTasks > 0 && candidate.passRate >= baseline.passRate - maxDrop;

  const baselineVariant = baselineRuns[0]?.variant ?? "baseline";
  const candidateVariant = candidateRuns[0]?.variant ?? "candidate";
  const passPct = `${Math.round(candidate.passRate * 100)}% vs ${Math.round(baseline.passRate * 100)}%`;
  const costNote =
    candidate.costPerSuccessfulTaskUsd !== null
      ? `$${candidate.costPerSuccessfulTaskUsd.toFixed(4)}/success`
      : "no successes";
  const summary = `Eval gate ${gatePassed ? "PASSED" : "FAILED"} (${candidateVariant} vs ${baselineVariant}): passRate=${passPct}, ${costNote}, cacheHit=${Math.round(candidate.overallCacheHitRate * 100)}%`;

  return {
    baselineVariant,
    candidateVariant,
    baseline,
    candidate,
    passRateDelta,
    costPerSuccessDeltaUsd,
    costDeltaPct,
    reviseRoundsDelta,
    slopFindingsDelta,
    cacheHitDelta,
    gatePassed,
    summary,
  };
}
