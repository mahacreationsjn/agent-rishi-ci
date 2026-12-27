import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoldenTask } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  compareGuidance,
  type GuidanceArm,
  type GuidanceRun,
  planRuns,
  promptFor,
  spentUsd,
} from "../src/services/evals/golden-guidance";
import { guidanceReport, summarizeGuidance } from "../src/services/evals/golden-guidance-report";
import { addedDependencies, changeSize } from "../src/services/evals/golden-measure";
import type { GoldenCandidateExecution } from "../src/services/evals/golden-runner";
import { removeTree } from "./support/remove-tree";

/** The engineering guidance measured on the golden tasks (docs/evals.md). */

const task = (id: string): GoldenTask => ({
  id,
  title: id,
  category: "feature",
  complexity: "low",
  baseCommit: "abcdef1",
  referenceCommit: "abcdef1",
  prompt: `Do ${id}`,
  targetFiles: ["a.ts"],
  gradingChecks: [{ id: "a", kind: "file_exists", target: "a.ts", description: "a.ts" }],
});
const tasks = [task("one"), task("two"), task("three")];

const run = (
  arm: GuidanceArm,
  over: { task?: string; repeat?: number; passed?: boolean; lines?: number; cost?: number } = {},
  more: Partial<GuidanceRun> = {},
): GuidanceRun => ({
  arm,
  repeat: over.repeat ?? 1,
  order: 1,
  size: {
    production: { added: over.lines ?? 100, removed: 0 },
    tests: { added: 20, removed: 0 },
    other: { added: 0, removed: 0 },
  },
  failedChecks: [],
  addedDependencies: [],
  regressions: [],
  result: {
    taskId: over.task ?? "one",
    passed: over.passed ?? true,
    reviseRounds: 0,
    slopFindings: 0,
    tokens: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    costUsd: over.cost ?? 0.05,
    cacheHitRate: 0,
    durationMs: 1_000,
    variant: arm,
    error: null,
  },
  ...more,
});
/** Both ways, for five tasks, with half the code when guided. */
const good = ["a", "b", "c", "d", "e"].flatMap((id) => [
  run("current", { task: id }),
  run("guided", { task: id, lines: 50 }),
]);

const folders: string[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) removeTree(f);
});
const repo = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), "agent-rishi-guidance-"));
  folders.push(root);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  git("add", "-A");
  git("-c", "user.name=D", "-c", "user.email=d@example.com", "commit", "-q", "-m", "base");
  return root;
};

describe("the order of the runs", () => {
  it("has every task both ways as often as asked, shuffled, and the same again for a seed", () => {
    const plan = planRuns(["one", "two", "three"], 3, 7);
    expect(plan).toHaveLength(18);
    expect(new Set(plan.map((p) => `${p.taskId} ${p.arm} ${p.repeat}`)).size).toBe(18);
    expect(plan.map((p) => p.order)).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
    expect(plan.slice(0, 6).every((p) => p.repeat === 1)).toBe(true);
    expect(planRuns(["one", "two", "three"], 3, 7)).toEqual(plan);
    expect(planRuns(["one", "two", "three"], 3, 8)).not.toEqual(plan);
  });
});

describe("a run's first message", () => {
  it("differs between the two ways by the guidance alone", () => {
    const current = promptFor(tasks[0] as GoldenTask, "current");
    const guided = promptFor(tasks[0] as GoldenTask, "guided");
    expect(current).toContain("Do one");
    expect(guided.startsWith(current)).toBe(true);
    expect(guided.slice(current.length)).toContain("every caller");
  });
});

const NOTHING_SPENT: GoldenCandidateExecution = {
  tokens: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  costUsd: 0,
  durationMs: 5,
};

describe("the measurement", () => {
  const measure = (cost: number, over: Partial<Parameters<typeof compareGuidance>[0]> = {}) => {
    const roots: string[] = [];
    const work: GoldenCandidateExecution = {
      tokens: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: cost,
      durationMs: 5,
    };
    return {
      roots,
      result: compareGuidance({
        tasks,
        repeat: 2,
        seed: 1,
        maxCostUsd: 5,
        workers: 2,
        prepare: async () => {
          const root = repo({ "b.ts": "export {};\n" });
          roots.push(root);
          return { root, dispose: async () => {} };
        },
        findRegressions: async () => [],
        runCommandCheck: () => ({ passed: true, detail: "" }),
        execute: async (_task, root) => {
          writeFileSync(join(root, "a.ts"), "export const a = 1;\n\nexport const b = 2;\n");
          return work;
        },
        ...over,
      }),
    };
  };

  it("keeps what a failed check said", async () => {
    const { result } = measure(0.01, { execute: async () => NOTHING_SPENT });
    const [run] = (await result).runs;
    expect(run?.failedChecks).toHaveLength(1);
    expect(run?.failures).toEqual([`${run?.failedChecks[0]}: Missing a.ts`]);
  });

  it("does every run in a folder of its own and counts what changed", async () => {
    const { roots, result } = measure(0.01);
    const { runs, stopped } = await result;
    expect(stopped).toBeNull();
    expect(runs).toHaveLength(12);
    expect(new Set(roots).size).toBe(12);
    expect(runs[0]).toMatchObject({ size: { production: { added: 2, removed: 0 } } });
    expect(runs.every((r) => r.result.passed)).toBe(true);
  });

  it("counts what an agent committed too", async () => {
    const commit = async (_task: GoldenTask, root: string) => {
      writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
      const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
      git("add", "-A");
      git("-c", "user.name=A", "-c", "user.email=a@example.com", "commit", "-q", "-m", "work");
      writeFileSync(join(root, "c.ts"), "export const c = 1;\n");
      return { ...NOTHING_SPENT, costUsd: 0.01 };
    };
    const { runs } = await measure(0, { repeat: 1, tasks: tasks.slice(0, 1), execute: commit })
      .result;
    expect(runs.map((r) => r.size.production.added)).toEqual([2, 2]);
  });

  it("starts no run that could take the cost past the limit", async () => {
    const { runs, stopped } = await measure(0.4, { maxCostUsd: 2 }).result;
    expect(stopped).toMatch(/limit of \$2/);
    expect(spentUsd(runs)).toBeLessThanOrEqual(2);
    expect(runs.length).toBeGreaterThan(1);
  });

  it("counts a run without a known cost as a dear one", async () => {
    const { runs, stopped } = await measure(0, { maxCostUsd: 1 }).result;
    expect(stopped).toMatch(/limit/);
    expect(runs.length).toBeLessThan(12);
  });

  it("waits for a usage limit to reset, does that run again and counts what it cost", async () => {
    const retryAt = Date.now() + 3_600_000;
    let calls = 0;
    const waits: number[] = [];
    const lost: number[] = [];
    const { result, roots } = measure(0, {
      repeat: 1,
      workers: 1,
      execute: async () => {
        calls += 1;
        const over = calls === 2 ? { brokenOff: { retryAt }, error: "broken off" } : {};
        return { ...NOTHING_SPENT, costUsd: 0.01, ...over };
      },
      sleep: async (ms) => {
        waits.push(ms);
      },
      onBrokenOff: (_run, _at, lostUsd) => lost.push(lostUsd),
    });
    const { runs, stopped } = await result;
    expect(stopped).toBeNull();
    expect(runs.map((r) => r.order)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(runs.every((r) => r.result.error === null)).toBe(true);
    expect(roots).toHaveLength(7);
    expect(lost).toEqual([0.01]);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(3_600_000);
  });

  it("goes on after the runs already done", async () => {
    const first = await measure(0.01, { maxCostUsd: 0.2, workers: 1 }).result;
    expect(first.runs.length).toBeLessThan(12);
    const { roots, result } = measure(0.01, { done: first.runs });
    const { runs } = await result;
    expect(runs).toHaveLength(12);
    expect(roots).toHaveLength(12 - first.runs.length);
  });
});

describe("what a change amounts to", () => {
  it("counts the app's lines, its tests and the rest apart, without blank lines", () => {
    const patch = "--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n-old\n+new\n+\n+more\n same\n";
    const size = changeSize(
      ["apps/web/src/a.tsx", "apps/web/test/a.test.tsx", "docs/a.md", "package.json"].map(
        (path) => ({ path, patch }),
      ),
    );
    expect(size).toEqual({
      production: { added: 2, removed: 1 },
      tests: { added: 2, removed: 1 },
      other: { added: 4, removed: 2 },
    });
  });

  it("names the packages it added", async () => {
    const root = repo({ "package.json": '{"dependencies":{"zod":"4"}}' });
    mkdirSync(join(root, "app"));
    writeFileSync(join(root, "package.json"), '{"dependencies":{"zod":"5","dayjs":"1"}}');
    writeFileSync(join(root, "app", "package.json"), '{"devDependencies":{"left-pad":"1"}}');
    const patches = ["package.json", "app/package.json"].map((path) => ({ path, patch: "" }));
    expect(await addedDependencies(root, patches)).toEqual(["dayjs", "left-pad"]);
  });
});

describe("whether to switch it on", () => {
  const verdict = (runs: GuidanceRun[], planned = runs.length) => summarizeGuidance(runs, planned);

  it("says yes to less code with the same quality", () => {
    const s = verdict(good);
    expect(s).toMatchObject({ pairs: 5, recommend: true, reasons: [] });
    expect(s.figures["Production lines added"].ratio).toBeLessThan(0.55);
    expect(guidanceReport(good, good.length)).toContain("Switch it on: **yes**");
  });

  it.each([
    [
      "a run that no longer passes",
      (r: GuidanceRun) => ({ ...r, result: { ...r.result, passed: false } }),
      /Fewer runs passed/,
    ],
    [
      "a broken test of the project",
      (r: GuidanceRun) => ({ ...r, regressions: ["x.test.ts"] }),
      /own tests/,
    ],
    [
      "a new dependency",
      (r: GuidanceRun) => ({ ...r, addedDependencies: ["dayjs"] }),
      /dependencies/,
    ],
  ])("says no because of %s", (_name, spoil, why) => {
    const at = good.findIndex((r) => r.arm === "guided");
    const s = verdict(good.map((r, i) => (i === at ? spoil(r) : r)));
    expect(s.recommend).toBe(false);
    expect(s.reasons.join()).toMatch(why);
  });

  it("says no to fewer tests, to no gain, and to a measurement that broke off", () => {
    const untested = good.map((r) =>
      r.arm === "guided" ? { ...r, size: { ...r.size, tests: { added: 1, removed: 0 } } } : r,
    );
    expect(verdict(untested).reasons.join()).toMatch(/Fewer test lines/);
    const same = good.map((r) => run(r.arm, { task: r.result.taskId }));
    expect(verdict(same).reasons.join()).toMatch(/Neither/);
    expect(verdict(good, 60).reasons.join()).toMatch(/Only 10 of 60/);
    expect(verdict([], 60).recommend).toBe(false);
  });
});
