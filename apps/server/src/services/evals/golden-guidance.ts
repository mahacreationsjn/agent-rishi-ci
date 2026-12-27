import { EvalTaskRunResult, type GoldenTask } from "@agent-rishi/contracts";
import { z } from "zod";
import { workRules } from "../factory/prompts";
import { addedDependencies, ChangeSize, changeSize, regressions } from "./golden-measure";
import {
  type CommandCheckRunner,
  evaluateGoldenSuite,
  type GoldenCandidateExecution,
  type GoldenCheckOutcome,
  type GoldenTestRevealer,
  type GoldenWorkspacePreparer,
} from "./golden-runner";

/**
 * The factory's engineering guidance measured (docs/evals.md): each golden task done with the
 * builder's rules as they are (`current`) and with the guidance (`guided`), in random order, every
 * time in a snapshot of its own. `pnpm eval:golden --guidance` runs it.
 */

export const GuidanceArm = z.enum(["current", "guided"]);
export type GuidanceArm = z.infer<typeof GuidanceArm>;

export const GuidanceRun = z.strictObject({
  arm: GuidanceArm,
  repeat: z.number().int().min(1),
  /** Its place in the random order. */
  order: z.number().int().min(1),
  result: EvalTaskRunResult,
  size: ChangeSize,
  /** Names of the checks that failed. */
  failedChecks: z.array(z.string()),
  /** What those checks said, to tell the agent's mistake from a machine that ended them. */
  failures: z.array(z.string()).optional(),
  addedDependencies: z.array(z.string()),
  /** The project's own tests it broke; null when that isn't known. */
  regressions: z.array(z.string()).nullable(),
});
export type GuidanceRun = z.infer<typeof GuidanceRun>;

export interface PlannedRun {
  taskId: string;
  arm: GuidanceArm;
  repeat: number;
  order: number;
}

/** A small seeded generator (mulberry32), so an order can be made again. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Every task both ways, `repeat` times, in an order `seed` decides. It is shuffled within each
 * round, so that a measurement the cost limit ends has done both ways about equally often.
 */
export function planRuns(taskIds: readonly string[], repeat: number, seed: number): PlannedRun[] {
  const random = seeded(seed);
  const plan: PlannedRun[] = [];
  for (let round = 1; round <= repeat; round += 1) {
    const runs = taskIds.flatMap((taskId) =>
      GuidanceArm.options.map((arm) => ({ taskId, arm, repeat: round, order: 0 })),
    );
    for (let i = runs.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [runs[i], runs[j]] = [runs[j] as PlannedRun, runs[i] as PlannedRun];
    }
    for (const run of runs) plan.push({ ...run, order: plan.length + 1 });
  }
  return plan;
}

/** How long to wait when the provider didn't say until when. */
const UNKNOWN_WAIT_MS = 10 * 60_000;
/** A reset takes a moment to arrive everywhere. */
const RESET_MARGIN_MS = 60_000;

/** The least set aside for a run before it starts, in US dollars. */
const MIN_RESERVE_USD = 0.15;

/**
 * What is set aside for a run whose cost isn't known yet (or never became known): half as much
 * again as the dearest so far.
 */
const reserveFor = (runs: readonly GuidanceRun[]): number =>
  Math.max(MIN_RESERVE_USD, 1.5 * Math.max(0, ...runs.map((r) => r.result.costUsd)));

/** What `runs` cost at most: a run without a known cost counts with what was set aside for it. */
export function spentUsd(runs: readonly GuidanceRun[]): number {
  const reserve = reserveFor(runs);
  return runs.reduce((sum, r) => sum + (r.result.costUsd || reserve), 0);
}

/** The first message of a run: the task, and the rules a factory's builder gets. */
export const promptFor = (task: GoldenTask, arm: GuidanceArm): string =>
  [task.prompt, "", ...workRules(arm === "guided")].join("\n");

export async function compareGuidance(input: {
  tasks: readonly GoldenTask[];
  repeat: number;
  seed: number;
  /** Start no run that could take the total past this. */
  maxCostUsd: number;
  /** Runs done at the same time. */
  workers: number;
  /** Runs of an earlier start of the same measurement, not done again. */
  done?: readonly GuidanceRun[];
  /** What runs that don't count have cost before. */
  lostUsd?: number;
  /** Waits, after the provider broke a run off. */
  sleep?: (ms: number) => Promise<void>;
  onBrokenOff?: (run: PlannedRun, resumeAt: number, lostUsd: number) => void;
  prepare: GoldenWorkspacePreparer;
  runCommandCheck: CommandCheckRunner;
  revealTests?: GoldenTestRevealer;
  /** Finds the project's own tests a change broke. */
  findRegressions?: typeof regressions;
  execute: (task: GoldenTask, root: string) => Promise<GoldenCandidateExecution>;
  onStart?: (run: PlannedRun) => void;
  onRun?: (runs: GuidanceRun[]) => void;
}): Promise<{ runs: GuidanceRun[]; planned: number; stopped: string | null }> {
  const findRegressions = input.findRegressions ?? regressions;
  const plan = planRuns(
    input.tasks.map((t) => t.id),
    input.repeat,
    input.seed,
  );
  const runs = [...(input.done ?? [])];
  const isDone = (p: PlannedRun) => runs.some((r) => r.order === p.order);
  const left = plan.filter((p) => !isDone(p));
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lostUsd = input.lostUsd ?? 0;
  /** No run starts before this. */
  let resumeAt = 0;
  let running = 0;
  let stopped: string | null = null;

  const work = async (): Promise<void> => {
    for (;;) {
      if (stopped || left.length === 0) return;
      if (resumeAt > Date.now()) {
        await sleep(resumeAt - Date.now());
        resumeAt = 0;
        continue;
      }
      const spent = spentUsd(runs) + lostUsd;
      if (spent + (running + 1) * reserveFor(runs) > input.maxCostUsd) {
        // One that is running may turn out cheaper than what is set aside for it.
        if (running === 0) {
          stopped = `The limit of $${input.maxCostUsd} doesn't allow another run ($${spent.toFixed(2)} spent)`;
          return;
        }
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      const next = left.shift() as PlannedRun;
      running += 1;
      input.onStart?.(next);
      try {
        const outcome = await once(next);
        if ("run" in outcome) runs.push(outcome.run);
        else {
          // It says nothing about the agent: it is done again, and what it cost still counts.
          left.unshift(next);
          lostUsd += outcome.costUsd || reserveFor(runs);
          resumeAt = (outcome.retryAt ?? Date.now() + UNKNOWN_WAIT_MS) + RESET_MARGIN_MS;
          input.onBrokenOff?.(next, resumeAt, lostUsd);
        }
      } catch (error) {
        stopped = error instanceof Error ? error.message : String(error);
      } finally {
        running -= 1;
      }
      runs.sort((a, b) => a.order - b.order);
      input.onRun?.(runs);
    }
  };

  const once = async (
    planned: PlannedRun,
  ): Promise<{ run: GuidanceRun } | { retryAt: number | null; costUsd: number }> => {
    let exec: GoldenCandidateExecution | undefined;
    const task = input.tasks.find((t) => t.id === planned.taskId) as GoldenTask;
    const hidden = new Set(
      task.gradingChecks.filter((c) => c.kind === "vitest").map((c) => c.target),
    );
    let size = changeSize([]);
    let added: string[] = [];
    let failed: GoldenCheckOutcome[] = [];
    let broken: string[] | null = null;
    let patches: { path: string; patch: string }[] = [];
    const { runs: results } = await evaluateGoldenSuite({
      tasks: [task],
      variant: planned.arm,
      prepare: input.prepare,
      runCommandCheck: input.runCommandCheck,
      revealTests: input.revealTests,
      executeTask: async (t, root) => {
        exec = await input.execute({ ...t, prompt: promptFor(t, planned.arm) }, root);
        return exec;
      },
      onChange: async (root, changed) => {
        patches = changed;
        size = changeSize(changed);
        added = await addedDependencies(root, changed).catch(() => ["(not known)"]);
      },
      onGraded: async (root, checks) => {
        if (exec?.brokenOff) return;
        failed = checks.filter((c) => !c.passed);
        // What the run cost must not be lost because this went wrong.
        broken = await findRegressions(root, patches, hidden).catch(() => null);
      },
    });
    if (exec?.brokenOff) return { retryAt: exec.brokenOff.retryAt, costUsd: exec.costUsd };
    const run: GuidanceRun = {
      arm: planned.arm,
      repeat: planned.repeat,
      order: planned.order,
      result: results[0] as EvalTaskRunResult,
      size,
      failedChecks: failed.map((c) => c.checkId),
      failures: failed.map((c) => `${c.checkId}: ${c.detail}`),
      addedDependencies: added,
      regressions: broken,
    };
    return { run };
  };

  await Promise.all(Array.from({ length: input.workers }, work));
  return { runs, planned: plan.length, stopped };
}
