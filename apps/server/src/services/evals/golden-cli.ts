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
import { NoopUtilityService } from "../utility";
import { type GoldenAgent, sessionExecutor } from "./golden-agent";
import { runCommandCheck } from "./golden-checks";
import {
  checkGoldenDataset,
  DEFAULT_GOLDEN_DATASET_PATH,
  evaluateGoldenSuite,
  filterGoldenTasks,
  loadGoldenDataset,
} from "./golden-runner";
import { referenceTests, snapshotWorkspaces } from "./golden-workspace";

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
    },
  });
  const taskIds = values.tasks ? values.tasks.split(",").map((s) => s.trim()) : null;
  const install = !values["no-install"];
  if (values.check) return { mode: "check", taskIds, install };
  if (!values.provider) throw new Error(`--provider is required\n\n${USAGE}`);
  const effort = values.effort ? ReasoningEffort.parse(values.effort) : undefined;
  const variant =
    values.variant ??
    [values.provider, values.model]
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
    const results = await checkGoldenDataset({ tasks, prepare, runCommandCheck, revealTests });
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
    for (const r of report.runs) {
      const how = r.error ?? `${r.checksPassed}/${r.checksTotal} checks`;
      console.log(`${r.passed ? "pass" : "FAIL"} ${r.taskId}: ${how}, $${r.costUsd.toFixed(4)}`);
    }
    const m = report.metrics;
    console.log(`\n${m.passedTasks}/${m.totalTasks} passed, $${m.totalCostUsd.toFixed(4)} in all`);
    if (report.comparison) console.log(report.comparison.summary);
    mkdirSync(dirname(args.out), { recursive: true });
    const finishedAt = new Date().toISOString();
    writeFileSync(
      args.out,
      `${JSON.stringify({ agent: args.agent, finishedAt, ...report }, null, 2)}\n`,
    );
    console.log(`Report: ${args.out}`);
    return report.comparison && !report.comparison.gatePassed ? 1 : 0;
  } finally {
    await server.close({ stopRunner: true });
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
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
