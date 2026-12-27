import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GoldenTask } from "@agent-rishi/contracts";
import { gitTrustArgs } from "@agent-rishi/providers";
import { runTool } from "../exec";
import type { GoldenTestRevealer, GoldenWorkspacePreparer } from "./golden-runner";

/**
 * Snapshots for golden tasks (docs/evals.md): the files of one commit in a new repository of
 * one commit, so the agent can't read the answer from later history.
 */

const INSTALL_TIMEOUT_MS = 15 * 60_000;
/** The open tasks' answers and hidden tests. */
const OPEN_TASKS = "evals/golden-tasks/open";

/** Make snapshots of `repo`'s commits, with the project's dependencies installed when asked. */
export function snapshotWorkspaces(
  repo: string,
  opts: { install: boolean },
): GoldenWorkspacePreparer {
  return async (task, commit) => {
    const root = await mkdtemp(join(tmpdir(), `agent-rishi-${task.id}-`));
    const dispose = () => rm(root, { recursive: true, force: true, maxRetries: 5 });
    try {
      await extract(repo, commit, root);
      const git = (...args: string[]) => run("git", ["-C", root, ...args], root);
      await git("init", "-q", "-b", "main");
      await git("add", "-A");
      await git(
        "-c",
        "user.name=Golden task",
        "-c",
        "user.email=golden-task@agent-rishi.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "--no-verify",
        "-m",
        `Base of ${task.id} (${commit})`,
      );
      if (opts.install && existsSync(join(root, "pnpm-lock.yaml"))) {
        await run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], root);
      }
      return { root, dispose };
    } catch (error) {
      await dispose();
      throw error;
    }
  };
}

/**
 * The hidden tests: every `vitest` check's file as the reference commit has it, written over
 * whatever the agent left there. The agent never sees them, and can't grade its own work.
 */
export function referenceTests(repo: string): GoldenTestRevealer {
  return async (task, root) => {
    for (const check of task.gradingChecks) {
      if (check.kind !== "vitest") continue;
      const file = join(root, check.target);
      if (task.open) {
        await mkdir(dirname(file), { recursive: true });
        await copyFile(openFile(repo, task, check.target), file);
        continue;
      }
      const res = await runTool(
        "git",
        ["-C", repo, ...gitTrustArgs(), "show", `${task.referenceCommit}:${check.target}`],
        { timeoutMs: 60_000, maxOutput: 16 * 1024 * 1024 },
      );
      if (res.code !== 0) {
        throw new Error(`${check.target} isn't in ${task.referenceCommit}: ${res.stderr.trim()}`);
      }
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, res.stdout);
    }
  };
}

/** The file beside the dataset that holds an open task's hidden test. */
function openFile(repo: string, task: GoldenTask, target: string): string {
  const file = task.open?.tests[target];
  if (!file) throw new Error(`${task.id} has no hidden test for ${target}`);
  return join(repo, OPEN_TASKS, file);
}

/** Does an open task's work with the answer kept beside the dataset. */
export function openAnswers(repo: string): (task: GoldenTask, root: string) => Promise<void> {
  return async (task, root) => {
    if (!task.open) return;
    const patch = join(repo, OPEN_TASKS, task.open.answer);
    await run("git", ["-C", root, "apply", "--ignore-whitespace", patch], root);
  };
}

/**
 * Names a task's hidden tests import that neither its base commit nor its prompt has: the agent
 * can't know them, so nobody could pass.
 */
export function unnamedImports(repo: string): (task: GoldenTask) => Promise<string[]> {
  const git = (...args: string[]) =>
    runTool("git", ["-C", repo, ...gitTrustArgs(), ...args], {
      timeoutMs: 60_000,
      maxOutput: 16 * 1024 * 1024,
    });
  return async (task) => {
    const missing = new Set<string>();
    for (const check of task.gradingChecks) {
      if (check.kind !== "vitest") continue;
      const stdout = task.open
        ? await readFile(openFile(repo, task, check.target), "utf8")
        : (await git("show", `${task.referenceCommit}:${check.target}`)).stdout;
      for (const [, names = ""] of stdout.matchAll(/^import (?:type )?\{([^}]*)\} from/gm)) {
        for (const part of names.split(",")) {
          const name = part
            .trim()
            .replace(/^type /, "")
            .split(" as ")[0]
            ?.trim();
          if (!name || task.prompt.includes(name)) continue;
          const known = await git("grep", "-q", "-w", "-F", "-e", name, task.baseCommit);
          if (known.code !== 0) missing.add(name);
        }
      }
    }
    return [...missing];
  };
}

async function run(command: string, args: string[], cwd: string): Promise<void> {
  const res = await runTool(command, args, { cwd, timeoutMs: INSTALL_TIMEOUT_MS });
  if (res.code !== 0) {
    const why = `${res.stderr}\n${res.stdout}`.trim().split("\n").slice(-3).join(" ");
    throw new Error(`${command} ${args[0] === "-C" ? args[2] : args[0]} failed: ${why}`);
  }
}

/** `git archive <commit> | tar -x`: the files alone. */
function extract(repo: string, commit: string, dir: string): Promise<void> {
  const git = spawn("git", ["-C", repo, ...gitTrustArgs(), "archive", "--format=tar", commit], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  // In `dir`, not `-C dir`: on Windows GNU tar (Git's) can't open a path with backslashes.
  const tar = spawn("tar", ["-x", "-f", "-"], { cwd: dir, stdio: ["pipe", "ignore", "pipe"] });
  git.stdout.pipe(tar.stdin);
  let stderr = "";
  for (const p of [git, tar]) p.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const done = (p: typeof git | typeof tar) =>
    new Promise<number | null>((resolve, reject) => {
      p.on("error", reject);
      p.on("close", resolve);
    });
  return Promise.all([done(git), done(tar)]).then(([a, b]) => {
    if (a !== 0 || b !== 0) throw new Error(stderr.trim() || `Couldn't read ${commit}`);
  });
}
