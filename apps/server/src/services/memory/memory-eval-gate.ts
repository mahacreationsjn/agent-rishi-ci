import {
  compareEvalRuns,
  type EvalComparisonReport,
  type EvalTaskRunResult,
  type GoldenTask,
  summarizeEvalRuns,
} from "@agent-rishi/contracts";
import {
  type CommandCheckRunner,
  evaluateGoldenSuite,
  type GoldenCandidateExecution,
  type GoldenEvalSuiteReport,
  type GoldenTestRevealer,
  type GoldenWorkspacePreparer,
} from "../evals/golden-runner";

/**
 * The memory's eval gate (§22): the golden tasks done without and with a memory, each in a
 * snapshot of its own and graded by the task's real checks there. The memory may be on by
 * default only when it passes. `pnpm eval:golden --memory` runs it (docs/evals.md).
 */

export interface MemoryEvalGateResult {
  memoryOff: GoldenEvalSuiteReport;
  memoryOn: GoldenEvalSuiteReport;
  comparison: EvalComparisonReport;
  /** Tasks the memory has nothing for: both runs would be the same, so neither is done. */
  leftOut: string[];
  /** Why it stopped before everything was done; null when it did it all. */
  stopped: string | null;
  enableMemoryByDefault: boolean;
}

/** With memory: something succeeds, no fewer tasks pass, and it costs less or needs fewer rounds. */
export function shouldEnableMemoryByDefault(comparison: EvalComparisonReport): boolean {
  if (!comparison.gatePassed || comparison.candidate.passedTasks === 0) return false;
  const costImprovedOrEqual =
    comparison.costPerSuccessDeltaUsd !== null && comparison.costPerSuccessDeltaUsd <= 0;
  const fewerRevises = comparison.reviseRoundsDelta < 0;
  return costImprovedOrEqual || fewerRevises;
}

export async function runMemoryEvalGate(input: {
  tasks: readonly GoldenTask[];
  /** What the memory has for a task, as the block its brief would carry; empty for nothing. */
  blockFor: (task: GoldenTask) => string;
  /** As for `pnpm eval:golden`: a snapshot per task, its command checks and its reference tests. */
  prepare: GoldenWorkspacePreparer;
  runCommandCheck: CommandCheckRunner;
  revealTests?: GoldenTestRevealer;
  /** Does the task in `root`, with `memoryBlock` in its brief; empty in the run without. */
  execute: (opts: {
    task: GoldenTask;
    root: string;
    memoryBlock: string;
  }) => Promise<GoldenCandidateExecution> | GoldenCandidateExecution;
  /** How often each task is done both ways (default once). One run of a task says little. */
  repeat?: number;
  /** Start no more once this much is spent, or when a run's cost isn't known. */
  maxCostUsd?: number;
  /** After a task was done both ways: what there is so far. */
  onPair?: (soFar: MemoryEvalGateResult) => void;
}): Promise<MemoryEvalGateResult> {
  const { prepare, runCommandCheck, revealTests, repeat = 1, maxCostUsd } = input;
  const blocks = new Map(input.tasks.map((t) => [t.id, input.blockFor(t)]));
  const tasks = input.tasks.filter((t) => blocks.get(t.id));
  const leftOut = input.tasks.filter((t) => !blocks.get(t.id)).map((t) => t.id);
  const off: EvalTaskRunResult[] = [];
  const on: EvalTaskRunResult[] = [];

  const run = async (task: GoldenTask, withMemory: boolean) => {
    const memoryBlock = withMemory ? (blocks.get(task.id) ?? "") : "";
    const { runs } = await evaluateGoldenSuite({
      tasks: [task],
      variant: withMemory ? "memory_on" : "memory_off",
      prepare,
      runCommandCheck,
      revealTests,
      executeTask: (t, root) => input.execute({ task: t, root, memoryBlock }),
    });
    (withMemory ? on : off).push(...runs);
  };
  const result = (stopped: string | null): MemoryEvalGateResult => {
    const comparison = compareEvalRuns(off, on);
    return {
      memoryOff: report("memory_off", off),
      memoryOn: report("memory_on", on),
      comparison,
      leftOut,
      stopped,
      enableMemoryByDefault: !stopped && shouldEnableMemoryByDefault(comparison),
    };
  };

  const pairs = Array.from({ length: repeat }, () => tasks).flat();
  for (const [i, task] of pairs.entries()) {
    const why = maxCostUsd === undefined ? null : overLimit([...off, ...on], maxCostUsd);
    if (why) return result(why);
    // By turns: the second run of a task can read what the first left in the provider's cache.
    const memoryFirst = i % 2 === 1;
    await run(task, memoryFirst);
    await run(task, !memoryFirst);
    input.onPair?.(result(i + 1 < pairs.length ? "Not done yet" : unknownCost([...off, ...on])));
  }
  return result(unknownCost([...off, ...on]));
}

const report = (variant: string, runs: EvalTaskRunResult[]): GoldenEvalSuiteReport => ({
  variant,
  runs: [...runs],
  metrics: summarizeEvalRuns(runs),
  comparison: null,
});

/** No price for the model, or the run broke off before its provider said what it spent. */
function unknownCost(runs: readonly EvalTaskRunResult[]): string | null {
  const unknown = runs.find((r) => r.costUsd === 0);
  return unknown
    ? `No cost is known for ${unknown.taskId}'s run, so the two sides and the limit can't be judged`
    : null;
}

function overLimit(runs: readonly EvalTaskRunResult[], maxCostUsd: number): string | null {
  const unknown = unknownCost(runs);
  if (unknown) return unknown;
  const spent = runs.reduce((sum, r) => sum + r.costUsd, 0);
  return spent >= maxCostUsd
    ? `The limit of $${maxCostUsd} is reached ($${spent.toFixed(2)} spent)`
    : null;
}
