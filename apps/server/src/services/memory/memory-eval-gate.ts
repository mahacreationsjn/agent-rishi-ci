import {
  compareEvalRuns,
  type EvalComparisonReport,
  type GoldenTask,
} from "@agent-rishi/contracts";
import {
  type CommandCheckRunner,
  evaluateGoldenSuite,
  type GoldenCandidateExecution,
  type GoldenEvalSuiteReport,
  type GoldenTestRevealer,
  type GoldenWorkspacePreparer,
} from "../evals/golden-runner";
import type { MemoryManager } from "./memory-manager";

/**
 * The memory's eval gate (§22): the golden tasks done without and with the project's memory, each
 * in a snapshot of its own and graded by the task's real checks there. The memory may be on by
 * default only when it passes.
 */

export interface MemoryEvalGateResult {
  memoryOff: GoldenEvalSuiteReport;
  memoryOn: GoldenEvalSuiteReport;
  comparison: EvalComparisonReport;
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

/** Longest task text a retrieval takes. */
const TASK_TEXT_MAX = 4_000;

export async function runMemoryEvalGate(input: {
  tasks: readonly GoldenTask[];
  projectId: string;
  memory: MemoryManager;
  /** As for `pnpm eval:golden`: a snapshot per task, its command checks and its reference tests. */
  prepare: GoldenWorkspacePreparer;
  runCommandCheck: CommandCheckRunner;
  revealTests?: GoldenTestRevealer;
  /** Does the task in `root`, with `memoryBlock` in its brief. */
  execute: (opts: {
    task: GoldenTask;
    root: string;
    memoryBlock: string;
    memoryEnabled: boolean;
  }) => Promise<GoldenCandidateExecution> | GoldenCandidateExecution;
}): Promise<MemoryEvalGateResult> {
  const { tasks, prepare, runCommandCheck, revealTests } = input;
  const run = (memoryEnabled: boolean) =>
    evaluateGoldenSuite({
      tasks,
      variant: memoryEnabled ? "memory_on" : "memory_off",
      prepare,
      runCommandCheck,
      revealTests,
      executeTask: async (task, root) => {
        const memoryBlock = memoryEnabled ? blockFor(input.memory, input.projectId, task) : "";
        return input.execute({ task, root, memoryBlock, memoryEnabled });
      },
    });
  const memoryOff = await run(false);
  const memoryOn = await run(true);
  const comparison = compareEvalRuns(memoryOff.runs, memoryOn.runs);
  return {
    memoryOff,
    memoryOn,
    comparison,
    enableMemoryByDefault: shouldEnableMemoryByDefault(comparison),
  };
}

function blockFor(memory: MemoryManager, projectId: string, task: GoldenTask): string {
  return memory.retrieveForTask({
    projectId,
    agentRole: "builder",
    taskText: `${task.title} ${task.prompt}`.slice(0, TASK_TEXT_MAX),
    changedModules: task.targetFiles,
  }).briefBlock;
}
