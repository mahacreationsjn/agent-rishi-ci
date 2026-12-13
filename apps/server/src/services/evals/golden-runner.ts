import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzePrDiffQuality,
  compareEvalRuns,
  computeCacheHitRate,
  type EvalAggregateMetrics,
  type EvalComparisonReport,
  type EvalTaskRunResult,
  type GoldenGradingCheck,
  type GoldenTask,
  type GoldenTaskCategory,
  type GoldenTaskComplexity,
  GoldenTaskDataset,
  type GoldenTaskTokens,
  type QualityPatchInput,
  summarizeEvalRuns,
} from "@agent-rishi/contracts";

/**
 * Phase M5 Golden Task Evaluation Runner.
 * Loads the golden task dataset, verifies hidden/grading checks, computes static slop findings,
 * cost per successful task, revise rounds, and cache hit rates, and compares candidate changes
 * against the recorded dataset baseline.
 */

export const DEFAULT_GOLDEN_DATASET_PATH = resolve(
  fileURLToPath(new URL("../../../../../evals/golden-tasks/dataset.json", import.meta.url)),
);

export interface GoldenTaskFilter {
  categories?: readonly GoldenTaskCategory[];
  complexities?: readonly GoldenTaskComplexity[];
  taskIds?: readonly string[];
}

export interface GoldenCheckOutcome {
  checkId: string;
  passed: boolean;
  detail: string;
}

export interface GoldenCandidateExecution {
  passed?: boolean;
  reviseRounds?: number;
  tokens: GoldenTaskTokens;
  costUsd: number;
  durationMs: number;
  patches?: readonly QualityPatchInput[];
  error?: string | null;
}

export type GoldenTaskExecutor = (
  task: GoldenTask,
  checks: GoldenCheckOutcome[],
) => Promise<GoldenCandidateExecution> | GoldenCandidateExecution;

export type CommandCheckRunner = (
  check: GoldenGradingCheck,
  repoRoot: string,
) => Promise<{ passed: boolean; detail: string }> | { passed: boolean; detail: string };

export interface GoldenEvalSuiteReport {
  variant: string;
  runs: EvalTaskRunResult[];
  metrics: EvalAggregateMetrics;
  comparison: EvalComparisonReport;
}

/** Load and Zod-validate the repository golden task dataset. */
export function loadGoldenDataset(datasetPath = DEFAULT_GOLDEN_DATASET_PATH): GoldenTaskDataset {
  const raw = readFileSync(datasetPath, "utf8");
  return GoldenTaskDataset.parse(JSON.parse(raw) as unknown);
}

/** Filter tasks by category, complexity, or explicit task ids while preserving dataset order. */
export function filterGoldenTasks(
  dataset: GoldenTaskDataset,
  filter: GoldenTaskFilter = {},
): GoldenTask[] {
  const categories = filter.categories ? new Set(filter.categories) : null;
  const complexities = filter.complexities ? new Set(filter.complexities) : null;
  const ids = filter.taskIds ? new Set(filter.taskIds) : null;
  return dataset.tasks.filter((task) => {
    if (categories && !categories.has(task.category)) return false;
    if (complexities && !complexities.has(task.complexity)) return false;
    if (ids && !ids.has(task.id)) return false;
    return true;
  });
}

/** Materialize baseline `EvalTaskRunResult` records directly from each task's stored baseline. */
export function baselineRunsFromTasks(
  tasks: readonly GoldenTask[],
  variant = "baseline",
): EvalTaskRunResult[] {
  return tasks.map((task) => ({
    taskId: task.id,
    passed: task.baseline.passRate >= 0.5,
    reviseRounds: Math.round(task.baseline.reviseRounds),
    slopFindings: task.baseline.slopFindings,
    tokens: { ...task.baseline.tokens },
    costUsd: task.baseline.costUsd,
    cacheHitRate: computeCacheHitRate(task.baseline.tokens),
    durationMs: task.baseline.durationMs,
    variant,
    checksPassed: task.gradingChecks.length,
    checksTotal: task.gradingChecks.length,
    error: null,
  }));
}

function safeRepoTarget(repoRoot: string, relativeTarget: string): string | null {
  const root = resolve(repoRoot);
  const full = resolve(root, relativeTarget);
  if (full !== root && !full.startsWith(`${root}${sep}`)) return null;
  return full;
}

/**
 * Execute deterministic file/symbol grading checks against `repoRoot` and delegate command-based
 * checks (`vitest`, `typecheck`, `lint`) to `runCommandCheck` when supplied.
 */
export async function runGoldenTaskChecks(
  task: GoldenTask,
  repoRoot: string,
  runCommandCheck?: CommandCheckRunner,
): Promise<GoldenCheckOutcome[]> {
  const outcomes: GoldenCheckOutcome[] = [];
  for (const check of task.gradingChecks) {
    if (check.kind === "file_exists") {
      const full = safeRepoTarget(repoRoot, check.target);
      const passed = full !== null && existsSync(full);
      outcomes.push({
        checkId: check.id,
        passed,
        detail: passed ? `Found ${check.target}` : `Missing ${check.target}`,
      });
      continue;
    }

    if (check.kind === "symbol_check") {
      const sepAt = check.target.indexOf("::");
      const filePart = sepAt >= 0 ? check.target.slice(0, sepAt) : check.target;
      const symbolPart = sepAt >= 0 ? check.target.slice(sepAt + 2) : "";
      const full = safeRepoTarget(repoRoot, filePart);
      if (!full || !existsSync(full)) {
        outcomes.push({ checkId: check.id, passed: false, detail: `Missing file ${filePart}` });
        continue;
      }
      const source = readFileSync(full, "utf8");
      const passed = symbolPart.length === 0 || source.includes(symbolPart);
      outcomes.push({
        checkId: check.id,
        passed,
        detail: passed
          ? `Symbol ${symbolPart || filePart} verified`
          : `Symbol ${symbolPart} not found in ${filePart}`,
      });
      continue;
    }

    if (runCommandCheck) {
      const res = await runCommandCheck(check, repoRoot);
      outcomes.push({ checkId: check.id, passed: res.passed, detail: res.detail });
    } else {
      outcomes.push({
        checkId: check.id,
        passed: false,
        detail: `No command runner registered for ${check.kind}:${check.target}`,
      });
    }
  }
  return outcomes;
}

/**
 * Evaluate a candidate configuration/prompt/memory variant across `tasks` and produce a
 * full `EvalComparisonReport` against the recorded dataset baseline.
 */
export async function evaluateGoldenSuite(input: {
  tasks: readonly GoldenTask[];
  variant: string;
  repoRoot: string;
  executeTask: GoldenTaskExecutor;
  runCommandCheck?: CommandCheckRunner;
  baselineVariant?: string;
  maxPassRateDrop?: number;
}): Promise<GoldenEvalSuiteReport> {
  const baseline = baselineRunsFromTasks(input.tasks, input.baselineVariant ?? "baseline");
  const runs: EvalTaskRunResult[] = [];

  for (const task of input.tasks) {
    const checks = await runGoldenTaskChecks(task, input.repoRoot, input.runCommandCheck);
    const checksPassed = checks.filter((c) => c.passed).length;
    const allChecksPassed = checks.length > 0 && checksPassed === checks.length;
    const exec = await input.executeTask(task, checks);
    const slopFindings = exec.patches?.length
      ? analyzePrDiffQuality(exec.patches).findings.length
      : 0;
    const passed = exec.passed ?? allChecksPassed;

    runs.push({
      taskId: task.id,
      passed,
      reviseRounds: exec.reviseRounds ?? 0,
      slopFindings,
      tokens: exec.tokens,
      costUsd: exec.costUsd,
      cacheHitRate: computeCacheHitRate(exec.tokens),
      durationMs: exec.durationMs,
      variant: input.variant,
      checksPassed,
      checksTotal: checks.length,
      error: exec.error ?? null,
    });
  }

  return {
    variant: input.variant,
    runs,
    metrics: summarizeEvalRuns(runs),
    comparison: compareEvalRuns(baseline, runs, { maxPassRateDrop: input.maxPassRateDrop }),
  };
}
