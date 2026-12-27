import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { EvalTaskRunResult, ReasoningEffort } from "@agent-rishi/contracts";
import { z } from "zod";
import { startServer } from "../../server";
import { runMemoryEvalGate } from "../memory/memory-eval-gate";
import { NoopUtilityService } from "../utility";
import { type GoldenAgent, sessionExecutor } from "./golden-agent";
import { runCommandCheck } from "./golden-checks";
import { compareGuidance, GuidanceRun, spentUsd } from "./golden-guidance";
import { guidanceReport, summarizeGuidance } from "./golden-guidance-report";
import { goldenMemoryBlocks, loadGoldenMemory } from "./golden-memory";
import {
  checkGoldenDataset,
  DEFAULT_GOLDEN_DATASET_PATH,
  evaluateGoldenSuite,
  filterGoldenTasks,
  loadGoldenDataset,
} from "./golden-runner";
import {
  openAnswers,
  referenceTests,
  snapshotWorkspaces,
  unnamedImports,
} from "./golden-workspace";

/**
 * `pnpm eval:golden` (docs/evals.md). Gives the golden tasks to an agent through a server of
 * its own, grades them, and writes a report; `--check` checks the dataset without a model.
 */

const USAGE = `pnpm eval:golden --provider <id> [--model <id>] [--effort <level>] [options]
pnpm eval:golden --check [options]

  --tasks <ids>       comma-separated task ids (default: all)
  --variant <name>    name of this run in the report (default: provider-model)
  --baseline <file>   an earlier report to compare with
  --out <file>        where to write the report
  --timeout <min>     longest a task may take (default 45)
  --memory            do each task without and with the memory, and compare: the memory's eval gate
  --repeat <n>        with --memory or --guidance: how often each task is done both ways (default 1)
  --guidance          do each task with the builder's rules as they are and with the guidance
  --seed <n>          with --guidance: what the random order is made from (default 1)
  --workers <n>       with --guidance: runs at the same time (default 1)
  --max-cost <usd>    with --memory or --guidance, required: start no more once this much is spent
                      (--guidance: none that could pass it); --guidance goes on from --out
  --no-install        don't install the project's dependencies in each snapshot`;

const REPO_ROOT = resolve(dirname(DEFAULT_GOLDEN_DATASET_PATH), "../..");

export type GoldenArgs =
  | { mode: "check"; taskIds: string[] | null; install: boolean }
  | {
      mode: "run";
      agent: GoldenAgent;
      taskIds: string[] | null;
      install: boolean;
      variant: string;
      baseline: string | null;
      /** Compare without and with the memory; null for a plain run. */
      memory: { repeat: number; maxCostUsd: number } | null;
      /** Compare without and with the engineering guidance; null for another run. */
      guidance: { repeat: number; maxCostUsd: number; seed: number; workers: number } | null;
      out: string;
      timeoutMs: number;
    };

export function parseGoldenArgs(argv: string[]): GoldenArgs {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      check: { type: "boolean" },
      provider: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      tasks: { type: "string" },
      variant: { type: "string" },
      baseline: { type: "string" },
      out: { type: "string" },
      timeout: { type: "string" },
      "no-install": { type: "boolean" },
      memory: { type: "boolean" },
      guidance: { type: "boolean" },
      seed: { type: "string" },
      workers: { type: "string" },
      repeat: { type: "string" },
      "max-cost": { type: "string" },
    },
  });
  const taskIds = values.tasks ? values.tasks.split(",").map((s) => s.trim()) : null;
  const install = !values["no-install"];
  if (values.check) return { mode: "check", taskIds, install };
  if (!values.provider) throw new Error(`--provider is required\n\n${USAGE}`);
  const effort = values.effort ? ReasoningEffort.parse(values.effort) : undefined;
  if (values.memory && values.guidance) throw new Error("--memory or --guidance, not both");
  const compares = values.memory ? "--memory" : values.guidance ? "--guidance" : null;
  const whole = (name: "repeat" | "workers") => {
    const n = Number(values[name] ?? 1);
    if (!Number.isInteger(n) || n < 1)
      throw new Error(`--${name} needs a whole number of 1 or more`);
    return n;
  };
  const both = { repeat: whole("repeat"), maxCostUsd: Number(values["max-cost"] ?? 0) };
  if (compares) {
    if (!(both.maxCostUsd > 0)) throw new Error(`${compares} needs --max-cost, in US dollars`);
    if (values.baseline) throw new Error(`${compares} compares its own two runs: no --baseline`);
  } else if (values.repeat || values["max-cost"]) {
    throw new Error("--repeat and --max-cost go with --memory or --guidance");
  }
  const seed = Number(values.seed ?? 1);
  if (!Number.isInteger(seed)) throw new Error("--seed needs a whole number");
  if (!values.guidance && (values.seed || values.workers)) {
    throw new Error("--seed and --workers go with --guidance");
  }
  const memory = values.memory ? both : null;
  const guidance = values.guidance ? { ...both, seed, workers: whole("workers") } : null;
  const variant =
    values.variant ??
    [values.provider, values.model, compares?.slice(2)]
      .filter(Boolean)
      .join("-")
      .replace(/[^\w.-]+/g, "-");
  const minutes = Number(values.timeout ?? 45);
  if (!(minutes > 0)) throw new Error("--timeout needs a number of minutes");
  const day = new Date().toISOString().slice(0, 10);
  return {
    mode: "run",
    agent: { provider: values.provider, model: values.model, effort },
    taskIds,
    install,
    variant,
    baseline: values.baseline ?? null,
    memory,
    guidance,
    out: values.out ?? join(REPO_ROOT, "evals/golden-tasks/results", `${variant}-${day}.json`),
    timeoutMs: minutes * 60_000,
  };
}

async function main(argv: string[]): Promise<number> {
  const args = parseGoldenArgs(argv);
  const dataset = loadGoldenDataset();
  const tasks = filterGoldenTasks(dataset, args.taskIds ? { taskIds: args.taskIds } : {});
  if (tasks.length === 0) throw new Error("No task matches --tasks");
  const prepare = snapshotWorkspaces(REPO_ROOT, { install: args.install });
  const revealTests = referenceTests(REPO_ROOT);

  if (args.mode === "check") {
    const results = await checkGoldenDataset({
      tasks,
      prepare,
      runCommandCheck,
      revealTests,
      answer: openAnswers(REPO_ROOT),
      unnamed: unnamedImports(REPO_ROOT),
    });
    for (const r of results) {
      console.log(`${r.ok ? "ok  " : "BAD "} ${r.taskId}${r.problem ? `: ${r.problem}` : ""}`);
    }
    return results.every((r) => r.ok) ? 0 : 1;
  }

  const baseline = args.baseline
    ? z
        .object({ runs: z.array(EvalTaskRunResult) })
        .parse(JSON.parse(readFileSync(args.baseline, "utf8"))).runs
    : undefined;
  const home = mkdtempSync(join(tmpdir(), "agent-rishi-eval-"));
  const token = randomUUID();
  const server = await startServer({
    port: 0,
    dataDir: home,
    token,
    waitForRunner: true,
    secrets: "memory",
    checkSetupOnStart: false,
    enableFakeProvider: args.agent.provider === "fake",
    // Only the agent's own spending is measured: no titles or follow-ups from another model.
    utility: new NoopUtilityService(),
  });
  try {
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${server.url}/api${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as unknown };
    };
    const execute = sessionExecutor(api, args.agent, { timeoutMs: args.timeoutMs });
    const save = (report: object) => {
      mkdirSync(dirname(args.out), { recursive: true });
      const finishedAt = new Date().toISOString();
      const all = { agent: args.agent, finishedAt, ...report };
      writeFileSync(args.out, `${JSON.stringify(all, null, 2)}\n`);
    };
    if (args.guidance) {
      const { workers, ...limits } = args.guidance;
      const measured = { tasks: tasks.map((t) => t.id), agent: args.agent, ...limits };
      const earlier = existsSync(args.out) ? earlierRuns(args.out, measured) : null;
      const done = earlier?.runs ?? [];
      let lostUsd = earlier?.lostUsd ?? 0;
      if (done.length) console.log(`Going on after ${done.length} runs of ${args.out}`);
      const planned = tasks.length * limits.repeat * 2;
      let latest: readonly GuidanceRun[] = done;
      const keep = (runs: GuidanceRun[], stopped: string | null) => {
        save({ measured, stopped, lostUsd, summary: summarizeGuidance(runs, planned), runs });
        writeFileSync(args.out.replace(/(\.json)?$/, ".md"), guidanceReport(runs, planned));
      };
      const { runs, stopped } = await compareGuidance({
        tasks,
        ...limits,
        workers,
        done,
        lostUsd,
        onBrokenOff: (r, resumeAt, lost) => {
          lostUsd = lost;
          keep([...latest], "Waits for the provider");
          const at = new Date(resumeAt).toISOString();
          console.log(`${r.order}/${planned} was broken off by the provider: again after ${at}`);
        },
        prepare,
        runCommandCheck,
        revealTests,
        execute: async (task, root) => execute(task, root),
        onStart: (r) => console.log(`… ${r.order}/${planned} ${r.taskId} (${r.arm})`),
        onRun: (soFar) => {
          latest = soFar;
          keep(soFar, "Not done yet");
          console.log(
            `${soFar.length}/${planned} done, $${(spentUsd(soFar) + lostUsd).toFixed(3)} spent`,
          );
        },
      });
      keep(runs, stopped);
      if (stopped) console.log(`Stopped early: ${stopped}`);
      console.log(`${guidanceReport(runs, planned)}\nReport: ${args.out}`);
      return summarizeGuidance(runs, planned).recommend ? 0 : 1;
    }
    if (args.memory) {
      const gate = await runMemoryEvalGate({
        tasks,
        blockFor: goldenMemoryBlocks(loadGoldenMemory()),
        prepare,
        runCommandCheck,
        revealTests,
        ...args.memory,
        execute: ({ task, root, memoryBlock }) => {
          console.log(`… ${task.id} ${memoryBlock ? "with" : "without"} the memory`);
          const prompt = [task.prompt, memoryBlock].filter(Boolean).join("\n\n");
          return execute({ ...task, prompt }, root);
        },
        // Kept after each task: what was paid for isn't lost when a later one breaks off.
        onPair: (soFar) => {
          save(soFar);
          for (const side of [soFar.memoryOff, soFar.memoryOn]) printRun(side.runs.at(-1));
        },
      });
      save(gate);
      if (gate.leftOut.length) console.log(`The memory has nothing for ${gate.leftOut.join(", ")}`);
      const { baseline: off, candidate: on } = gate.comparison;
      for (const [name, m] of Object.entries({ Without: off, With: on })) {
        const each = m.costPerSuccessfulTaskUsd;
        const cost = each === null ? "" : `, $${each.toFixed(4)} per task that passed`;
        console.log(`${name}: ${m.passedTasks}/${m.totalTasks} passed${cost}`);
      }
      if (gate.stopped) console.log(`Stopped early: ${gate.stopped}`);
      console.log(
        `On by default: ${gate.enableMemoryByDefault ? "yes" : "no"}\nReport: ${args.out}`,
      );
      return gate.enableMemoryByDefault ? 0 : 1;
    }
    const report = await evaluateGoldenSuite({
      tasks,
      variant: args.variant,
      prepare,
      runCommandCheck,
      revealTests,
      baseline,
      executeTask: (task, root) => {
        console.log(`… ${task.id}`);
        return execute(task, root);
      },
    });
    for (const r of report.runs) printRun(r);
    const m = report.metrics;
    console.log(`\n${m.passedTasks}/${m.totalTasks} passed, $${m.totalCostUsd.toFixed(4)} in all`);
    if (report.comparison) console.log(report.comparison.summary);
    save(report);
    console.log(`Report: ${args.out}`);
    return report.comparison && !report.comparison.gatePassed ? 1 : 0;
  } finally {
    await server.close({ stopRunner: true });
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** The runs an earlier start of the same measurement left in its report. */
export function earlierRuns(
  file: string,
  measured: object,
): { runs: GuidanceRun[]; lostUsd: number } {
  const earlier = z
    .object({
      measured: z.unknown(),
      runs: z.array(GuidanceRun),
      lostUsd: z.number().min(0).default(0),
    })
    .parse(JSON.parse(readFileSync(file, "utf8")));
  if (JSON.stringify(earlier.measured) !== JSON.stringify(measured)) {
    throw new Error(`${file} holds another measurement: choose another --out`);
  }
  return earlier;
}

function printRun(r?: EvalTaskRunResult): void {
  if (!r) return;
  const how = r.error ?? `${r.checksPassed}/${r.checksTotal} checks`;
  const result = `${r.passed ? "pass" : "FAIL"} ${r.taskId} (${r.variant})`;
  console.log(`${result}: ${how}, $${r.costUsd.toFixed(4)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
}
