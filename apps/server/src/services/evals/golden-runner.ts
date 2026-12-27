import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  summarizeEvalRuns,
} from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { runTool } from "../exec";
import { splitPatch } from "../workbench/diff-files";
import { checkTarget } from "./golden-checks";

/**
 * Golden task evals (docs/evals.md): each task is given to an agent in a snapshot of its base
 * commit, then graded by its checks in that snapshot. `pnpm eval:golden` runs it.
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

/** What the agent spent on a task; `error` when it didn't finish (the task then fails). */
export interface GoldenCandidateExecution {
  reviseRounds?: number;
  tokens: GoldenTaskTokens;
  costUsd: number;
  durationMs: number;
  error?: string | null;
  /**
   * The provider broke the work off, by a usage limit or a failure of its own, so it says nothing
   * about the agent: when to try again (epoch ms), or null when the provider didn't say.
   */
  brokenOff?: { retryAt: number | null };
}

/** Does the task in `root`, a snapshot of its base commit. */
export type GoldenTaskExecutor = (
  task: GoldenTask,
  root: string,
) => Promise<GoldenCandidateExecution> | GoldenCandidateExecution;

export type CommandCheckRunner = (
  check: GoldenGradingCheck,
  root: string,
) => Promise<{ passed: boolean; detail: string }> | { passed: boolean; detail: string };

/** A folder holding one commit of the project, removed by `dispose`. */
export interface GoldenWorkspace {
  root: string;
  dispose: () => Promise<void>;
}
export type GoldenWorkspacePreparer = (
  task: GoldenTask,
  commit: string,
) => Promise<GoldenWorkspace>;
/** Puts the reference commit's test files in `root` before it is graded. */
export type GoldenTestRevealer = (task: GoldenTask, root: string) => Promise<void>;

export interface GoldenEvalSuiteReport {
  variant: string;
  runs: EvalTaskRunResult[];
  metrics: EvalAggregateMetrics;
  /** Against the earlier run given as `baseline`; null without one. */
  comparison: EvalComparisonReport | null;
}

/** A task whose checks don't tell its base commit from its reference commit can't grade work. */
export interface GoldenDatasetCheck {
  taskId: string;
  ok: boolean;
  problem: string | null;
  base: GoldenCheckOutcome[];
  reference: GoldenCheckOutcome[];
}

const NO_TOKENS: GoldenTaskTokens = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

/** Load and validate the repository's golden task dataset. */
export function loadGoldenDataset(datasetPath = DEFAULT_GOLDEN_DATASET_PATH): GoldenTaskDataset {
  return GoldenTaskDataset.parse(JSON.parse(readFileSync(datasetPath, "utf8")) as unknown);
}

/** Filter tasks by category, complexity, or explicit task ids while preserving dataset order. */
export function filterGoldenTasks(
  dataset: GoldenTaskDataset,
  filter: GoldenTaskFilter = {},
): GoldenTask[] {
  const categories = filter.categories ? new Set(filter.categories) : null;
  const complexities = filter.complexities ? new Set(filter.complexities) : null;
  const ids = filter.taskIds ? new Set(filter.taskIds) : null;
  return dataset.tasks.filter(
    (task) =>
      (!categories || categories.has(task.category)) &&
      (!complexities || complexities.has(task.complexity)) &&
      (!ids || ids.has(task.id)),
  );
}

/** Run a task's checks in `root`. Command checks need `runCommandCheck`; without it they fail. */
export async function runGoldenTaskChecks(
  task: GoldenTask,
  root: string,
  runCommandCheck?: CommandCheckRunner,
): Promise<GoldenCheckOutcome[]> {
  const outcomes: GoldenCheckOutcome[] = [];
  for (const check of task.gradingChecks) {
    const res =
      check.kind === "file_exists" || check.kind === "symbol_check"
        ? checkTarget(check, root)
        : runCommandCheck
          ? await runCommandCheck(check, root)
          : { passed: false, detail: `No command runner for ${check.kind}` };
    outcomes.push({ checkId: check.id, ...res });
  }
  return outcomes;
}

/** Give every task to `executeTask` in a snapshot of its base commit, then grade it there. */
export async function evaluateGoldenSuite(input: {
  tasks: readonly GoldenTask[];
  variant: string;
  prepare: GoldenWorkspacePreparer;
  executeTask: GoldenTaskExecutor;
  runCommandCheck?: CommandCheckRunner;
  revealTests?: GoldenTestRevealer;
  /** Looks at what the agent changed, before the hidden tests are put in place. */
  onChange?: (root: string, patches: { path: string; patch: string }[]) => Promise<void>;
  /** The last to look at a snapshot, once it is graded. */
  onGraded?: (root: string, checks: GoldenCheckOutcome[]) => Promise<void>;
  /** An earlier run's results to compare with. */
  baseline?: readonly EvalTaskRunResult[];
  maxPassRateDrop?: number;
}): Promise<GoldenEvalSuiteReport> {
  const runs: EvalTaskRunResult[] = [];
  for (const task of input.tasks) {
    const ws = await input.prepare(task, task.baseCommit);
    try {
      const exec = await Promise.resolve(input.executeTask(task, ws.root)).catch(
        (error): GoldenCandidateExecution => ({
          tokens: NO_TOKENS,
          costUsd: 0,
          durationMs: 0,
          error: errorMessage(error),
        }),
      );
      const patches = await changesIn(ws.root);
      await input.onChange?.(ws.root, patches);
      await input.revealTests?.(task, ws.root);
      const checks = await runGoldenTaskChecks(task, ws.root, input.runCommandCheck);
      const checksPassed = checks.filter((c) => c.passed).length;
      await input.onGraded?.(ws.root, checks);
      runs.push({
        taskId: task.id,
        passed: !exec.error && checksPassed === checks.length,
        reviseRounds: exec.reviseRounds ?? 0,
        slopFindings: patches.length ? analyzePrDiffQuality(patches).findings.length : 0,
        tokens: exec.tokens,
        costUsd: exec.costUsd,
        cacheHitRate: computeCacheHitRate(exec.tokens),
        durationMs: exec.durationMs,
        variant: input.variant,
        checksPassed,
        checksTotal: checks.length,
        error: exec.error ?? null,
      });
    } finally {
      await ws.dispose();
    }
  }
  return {
    variant: input.variant,
    runs,
    metrics: summarizeEvalRuns(runs),
    comparison: input.baseline
      ? compareEvalRuns(input.baseline, runs, { maxPassRateDrop: input.maxPassRateDrop })
      : null,
  };
}

/**
 * Check the dataset itself, without a model: at its base commit some check of a task must
 * fail, and at its reference commit all of them must pass; its prompt names what they need.
 */
export async function checkGoldenDataset(input: {
  tasks: readonly GoldenTask[];
  prepare: GoldenWorkspacePreparer;
  runCommandCheck?: CommandCheckRunner;
  revealTests?: GoldenTestRevealer;
  /** Puts the answer of a task that isn't from the history in `root` (`openAnswers`). */
  answer?: (task: GoldenTask, root: string) => Promise<void>;
  /** Names the hidden tests need that the agent has no way to know (`unnamedImports`). */
  unnamed?: (task: GoldenTask) => Promise<string[]>;
}): Promise<GoldenDatasetCheck[]> {
  const at = async (task: GoldenTask, commit: string, answered: boolean) => {
    const ws = await input.prepare(task, commit);
    try {
      if (answered) await input.answer?.(task, ws.root);
      await input.revealTests?.(task, ws.root);
      return await runGoldenTaskChecks(task, ws.root, input.runCommandCheck);
    } finally {
      await ws.dispose();
    }
  };
  const results: GoldenDatasetCheck[] = [];
  for (const task of input.tasks) {
    const base = await at(task, task.baseCommit, false);
    const reference = await at(task, task.referenceCommit, true);
    const failing = reference.filter((c) => !c.passed).map((c) => c.checkId);
    const unnamed = (await input.unnamed?.(task)) ?? [];
    const problem = base.every((c) => c.passed)
      ? "Its checks already pass at the base commit"
      : failing.length
        ? `At the reference commit these fail: ${failing.join(", ")}`
        : unnamed.length
          ? `Its prompt doesn't name what its hidden tests import: ${unnamed.join(", ")}`
          : null;
    results.push({ taskId: task.id, ok: problem === null, problem, base, reference });
  }
  return results;
}

/** A snapshot's own first commit: an agent may have committed its work on top of it. */
export async function snapshotCommit(root: string): Promise<string> {
  const res = await runTool("git", ["-C", root, "rev-list", "--max-parents=0", "HEAD"], {
    timeoutMs: 60_000,
  });
  const first = res.stdout.trim().split("\n").at(-1);
  if (res.code !== 0 || !first) throw new Error(res.stderr.trim() || "git failed");
  return first;
}

/** What the agent changed in `root`, committed or not, without touching its index. */
async function changesIn(root: string): Promise<{ path: string; patch: string }[]> {
  const dir = await mkdtemp(join(tmpdir(), "agent-rishi-golden-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    const git = async (...args: string[]) => {
      const res = await runTool("git", ["-C", root, ...args], {
        env,
        timeoutMs: 120_000,
        maxOutput: 16 * 1024 * 1024,
      });
      if (res.code !== 0) throw new Error(res.stderr.trim() || "git failed");
      return res.stdout;
    };
    const base = await snapshotCommit(root);
    await git("read-tree", base);
    await git("add", "-A");
    const diff = await git(
      "diff",
      "--cached",
      base,
      "--no-color",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
    );
    return [...splitPatch(diff)].map(([path, patch]) => ({ path, patch }));
  } catch {
    return [];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
