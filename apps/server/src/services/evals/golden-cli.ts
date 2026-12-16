import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import { goldenMemoryBlocks, loadGoldenMemory } from "./golden-memory";
import {
  checkGoldenDataset,
  DEFAULT_GOLDEN_DATASET_PATH,
  evaluateGoldenSuite,
  filterGoldenTasks,
  loadGoldenDataset,
} from "./golden-runner";
import { referenceTests, snapshotWorkspaces, unnamedImports } from "./golden-workspace";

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
  --repeat <n>        with --memory: how often each task is done both ways (default 1)
  --max-cost <usd>    with --memory, required: start no more once this much is spent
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
      repeat: { type: "string" },
      "max-cost": { type: "string" },
    },
  });
  const taskIds = values.tasks ? values.tasks.split(",").map((s) => s.trim()) : null;
  const install = !values["no-install"];
  if (values.check) return { mode: "check", taskIds, install };
  if (!values.provider) throw new Error(`--provider is required\n\n${USAGE}`);
  const effort = values.effort ? ReasoningEffort.parse(values.effort) : undefined;
  const memory = values.memory
    ? { repeat: Number(values.repeat ?? 1), maxCostUsd: Number(values["max-cost"] ?? 0) }
    : null;
  if (memory) {
    if (!(memory.maxCostUsd > 0)) throw new Error("--memory needs --max-cost, in US dollars");
    if (!Number.isInteger(memory.repeat) || memory.repeat < 1) {
      throw new Error("--repeat needs a whole number of 1 or more");
    }
    if (values.baseline) throw new Error("--memory compares its own two runs: no --baseline");
  } else if (values.repeat || values["max-cost"]) {
    throw new Error("--repeat and --max-cost go with --memory");
  }
  const variant =
    values.variant ??
    [values.provider, values.model, memory && "memory"]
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
