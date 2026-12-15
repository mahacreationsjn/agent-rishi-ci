import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoldenTask } from "@agent-rishi/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sessionExecutor } from "../src/services/evals/golden-agent";
import { evaluateGoldenSuite } from "../src/services/evals/golden-runner";
import { snapshotWorkspaces } from "../src/services/evals/golden-workspace";
import { type Harness, startHarness } from "./support/harness";
import { removeTree } from "./support/remove-tree";

/** A golden task given to an agent session through the real server and runner. */
let h: Harness;
let repo: string;
let base: string;
beforeAll(async () => {
  h = await startHarness({ github: { sync: false } });
  repo = mkdtempSync(join(tmpdir(), "agent-rishi-golden-live-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" })
      .toString()
      .trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "export const a = 'one';\n");
  git("add", "-A");
  git("-c", "user.name=Dev", "-c", "user.email=dev@example.com", "commit", "-q", "-m", "one");
  base = git("rev-parse", "HEAD");
});
afterAll(async () => {
  await h?.close();
  if (repo) removeTree(repo);
});

it("runs the task as a session in the snapshot and reports what it spent", async () => {
  const task: GoldenTask = {
    id: "gt-live",
    title: "Say two",
    category: "bugfix",
    complexity: "low",
    baseCommit: base,
    referenceCommit: base,
    prompt: "Make a.ts say two",
    targetFiles: ["a.ts"],
    gradingChecks: [{ id: "two", kind: "symbol_check", target: "a.ts::two", description: "two" }],
  };
  const cwds: string[] = [];
  const execute = sessionExecutor(h.api, { provider: "fake" }, { timeoutMs: 60_000 });
  const report = await evaluateGoldenSuite({
    tasks: [task],
    variant: "fake",
    prepare: snapshotWorkspaces(repo, { install: false }),
    executeTask: async (t, root) => {
      const res = await execute(t, root);
      const sessions = (await h.api("GET", "/sessions")).body as { cwd: string }[];
      cwds.push(...sessions.map((s) => s.cwd));
      return res;
    },
  });
  // The Fake agent only answers: the run is measured, and the task isn't done.
  expect(report.runs[0]).toMatchObject({ passed: false, error: null, checksTotal: 1 });
  expect(report.runs[0]?.tokens.outputTokens).toBe(42);
  expect(cwds.some((c) => c.includes("agent-rishi-gt-live-"))).toBe(true);
});
