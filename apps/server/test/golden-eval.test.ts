import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoldenTask } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkGoldenDataset,
  evaluateGoldenSuite,
  type GoldenCandidateExecution,
} from "../src/services/evals/golden-runner";
import {
  referenceTests,
  snapshotWorkspaces,
  unnamedImports,
} from "../src/services/evals/golden-workspace";
import { removeTree } from "./support/remove-tree";

/** Golden tasks run against real snapshots of a repository's history (docs/evals.md). */
describe("golden task evals", () => {
  let repo: string;
  const commits: string[] = [];
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" })
      .toString()
      .trim();
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
    git("add", "-A");
    git("-c", "user.name=Dev", "-c", "user.email=dev@example.com", "commit", "-q", "-m", "work");
    commits.push(git("rev-parse", "HEAD"));
  };
  const task = (over: Partial<GoldenTask>): GoldenTask => ({
    id: "gt-fix",
    title: "Say two",
    category: "bugfix",
    complexity: "low",
    baseCommit: commits[0] as string,
    referenceCommit: commits[1] as string,
    prompt: "Make a.ts say two",
    targetFiles: ["a.ts"],
    gradingChecks: [
      { id: "two", kind: "symbol_check", target: "a.ts::two", description: "says two" },
    ],
    ...over,
  });
  const work: GoldenCandidateExecution = {
    tokens: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    costUsd: 0.01,
    durationMs: 5,
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "agent-rishi-golden-"));
    commits.length = 0;
    git("init", "-q", "-b", "main");
    commit({ "a.ts": "export const a = 'one';\n" });
    commit({ "a.ts": "export const a = 'two';\n", "b.ts": "export const b = 1;\n" });
  });
  afterEach(() => removeTree(repo));

  it("gives the agent the base commit alone, without the history that holds the answer", async () => {
    const prepare = snapshotWorkspaces(repo, { install: false });
    const ws = await prepare(task({}), commits[0] as string);
    try {
      expect(readFileSync(join(ws.root, "a.ts"), "utf8")).toContain("one");
      expect(existsSync(join(ws.root, "b.ts"))).toBe(false);
      const log = execFileSync("git", ["-C", ws.root, "rev-list", "--count", "--all"]);
      expect(log.toString().trim()).toBe("1");
    } finally {
      await ws.dispose();
    }
    expect(existsSync(ws.root)).toBe(false);
  });

  it("grades a task after the agent's work, not before", async () => {
    const report = await evaluateGoldenSuite({
      tasks: [task({})],
      variant: "candidate",
      prepare: snapshotWorkspaces(repo, { install: false }),
      executeTask: (_task, root) => {
        writeFileSync(join(root, "a.ts"), "// TODO: tidy\nexport const a = 'two';\n");
        return work;
      },
    });
    expect(report.runs[0]).toMatchObject({ passed: true, checksPassed: 1, slopFindings: 1 });
    expect(report.comparison).toBeNull();
  });

  it("fails a task whose agent failed, and compares with an earlier run", async () => {
    const prepare = snapshotWorkspaces(repo, { install: false });
    const earlier = await evaluateGoldenSuite({
      tasks: [task({})],
      variant: "earlier",
      prepare,
      executeTask: (_task, root) => {
        writeFileSync(join(root, "a.ts"), "export const a = 'two';\n");
        return work;
      },
    });
    const report = await evaluateGoldenSuite({
      tasks: [task({})],
      variant: "candidate",
      prepare,
      executeTask: () => ({ ...work, error: "It asked a question" }),
      baseline: earlier.runs,
    });
    expect(report.runs[0]).toMatchObject({ passed: false, error: "It asked a question" });
    expect(report.comparison?.gatePassed).toBe(false);
  });

  it("grades with the reference commit's tests, over the agent's own", async () => {
    const seen: string[] = [];
    await evaluateGoldenSuite({
      tasks: [
        task({ gradingChecks: [{ id: "t", kind: "vitest", target: "b.ts", description: "b" }] }),
      ],
      variant: "candidate",
      prepare: snapshotWorkspaces(repo, { install: false }),
      revealTests: referenceTests(repo),
      executeTask: (_task, root) => {
        writeFileSync(join(root, "b.ts"), "export const b = 'mine';\n");
        return work;
      },
      runCommandCheck: (check, root) => {
        seen.push(readFileSync(join(root, check.target), "utf8"));
        return { passed: true, detail: "ok" };
      },
    });
    expect(seen).toEqual(["export const b = 1;\n"]);
  });

  it("finds tasks whose checks can't tell the base from the answer", async () => {
    const results = await checkGoldenDataset({
      tasks: [
        task({}),
        task({
          id: "gt-weak",
          gradingChecks: [
            { id: "a", kind: "file_exists", target: "a.ts", description: "a.ts exists" },
          ],
        }),
      ],
      prepare: snapshotWorkspaces(repo, { install: false }),
    });
    expect(results.map((r) => [r.taskId, r.ok])).toEqual([
      ["gt-fix", true],
      ["gt-weak", false],
    ]);
    expect(results[1]?.problem).toMatch(/already pass/);
  });

  it("finds prompts that don't name what their hidden tests import", async () => {
    commit({
      "b.ts": "export const b = 1;\n",
      "b.test.ts": 'import { a } from "./a";\nimport { type Beta, b as two } from "./b";\n',
    });
    const hidden = {
      referenceCommit: commits.at(-1) as string,
      gradingChecks: [
        { id: "t", kind: "vitest" as const, target: "b.test.ts", description: "the test" },
      ],
    };
    const unnamed = unnamedImports(repo);
    expect(await unnamed(task({ ...hidden, prompt: "Add it" }))).toEqual(["Beta", "b"]);
    expect(await unnamed(task({ ...hidden, prompt: "Export Beta and b from b.ts" }))).toEqual([]);
  });
});
