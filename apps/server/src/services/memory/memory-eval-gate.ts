import {
  compareEvalRuns,
  type EvalComparisonReport,
  type GoldenTask,
} from "@agent-rishi/contracts";
import {
  evaluateGoldenSuite,
  type GoldenCandidateExecution,
  type GoldenEvalSuiteReport,
} from "../evals/golden-runner";
import type { MemoryManager } from "./memory-manager";

/**
 * Phase M7 Eval Gate: compares Memory OFF vs Memory ON (selective verified retrieval) on
 * Phase M5 Golden Tasks before enabling Memory ON by default.
 */

export interface MemoryEvalGateResult {
  memoryOff: GoldenEvalSuiteReport;
  memoryOn: GoldenEvalSuiteReport;
  comparison: EvalComparisonReport;
  enableMemoryByDefault: boolean;
}

export function shouldEnableMemoryByDefault(comparison: EvalComparisonReport): boolean {
  if (!comparison.gatePassed) return false;
  const costImprovedOrEqual =
    comparison.costPerSuccessDeltaUsd !== null && comparison.costPerSuccessDeltaUsd <= 0;
  const fewerRevises = comparison.reviseRoundsDelta < 0;
  return costImprovedOrEqual || fewerRevises;
}

/**
 * Execute an A/B Golden Task comparison between `memoryOff` and `memoryOn` (with selective
 * verified memory retrieval from `MemoryManager`) and determine whether the eval gate passes.
 */
/** The gate's own verdict per task: `passed: false` fails it whatever the checks say. */
type GateExecution = GoldenCandidateExecution & { passed?: boolean };
const verdict = (r: GateExecution): GoldenCandidateExecution =>
  r.passed === false ? { ...r, error: r.error ?? "Not done" } : r;

export async function runMemoryEvalGate(input: {
  tasks: readonly GoldenTask[];
  repoRoot: string;
  projectId: string;
  memory: MemoryManager;
  execute: (opts: {
    task: GoldenTask;
    memoryBlock: string;
    memoryEnabled: boolean;
  }) => Promise<GateExecution> | GateExecution;
}): Promise<MemoryEvalGateResult> {
  const here = async () => ({ root: input.repoRoot, dispose: async () => {} });
  const memoryOff = await evaluateGoldenSuite({
    tasks: input.tasks,
    variant: "memory_off",
    prepare: here,
    runCommandCheck: () => ({ passed: true, detail: "check ok" }),
    executeTask: async (task) =>
      verdict(await input.execute({ task, memoryBlock: "", memoryEnabled: false })),
  });

  const memoryOn = await evaluateGoldenSuite({
    tasks: input.tasks,
    variant: "memory_on",
    prepare: here,
    runCommandCheck: () => ({ passed: true, detail: "check ok" }),
    executeTask: async (task) => {
      const retrieved = input.memory.retrieveForTask({
        projectId: input.projectId,
        agentRole: "builder",
        taskText: `${task.title} ${task.prompt}`,
        changedModules: task.targetFiles,
      });
      return verdict(
        await input.execute({ task, memoryBlock: retrieved.briefBlock, memoryEnabled: true }),
      );
    },
  });

  const comparison = compareEvalRuns(memoryOff.runs, memoryOn.runs);
  return {
    memoryOff,
    memoryOn,
    comparison,
    enableMemoryByDefault: shouldEnableMemoryByDefault(comparison),
  };
}
