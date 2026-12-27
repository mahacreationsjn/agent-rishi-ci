import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { z } from "zod";
import { runTool } from "../exec";
import { snapshotCommit } from "./golden-runner";

/** What an agent's change to a golden task's snapshot amounts to (docs/evals.md). */

export const ChangedLines = z.strictObject({
  added: z.number().int().min(0),
  removed: z.number().int().min(0),
});
export const ChangeSize = z.strictObject({
  production: ChangedLines,
  tests: ChangedLines,
  /** Documentation, change notes, configuration and lock files. */
  other: ChangedLines,
});
export type ChangeSize = z.infer<typeof ChangeSize>;

export interface Patch {
  path: string;
  patch: string;
}

const TEST = /(^|\/)(tests?|e2e|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const CODE = /\.([cm]?[jt]sx?|css|html|sh|ps1|py|sql)$/;

export const kindOf = (path: string): keyof ChangeSize =>
  !CODE.test(path) ? "other" : TEST.test(path) ? "tests" : "production";

/** Lines added and removed, blank ones left out, apart for the app's code and its tests. */
export function changeSize(patches: readonly Patch[]): ChangeSize {
  const none = () => ({ added: 0, removed: 0 });
  const size: ChangeSize = { production: none(), tests: none(), other: none() };
  for (const { path, patch } of patches) {
    const lines = size[kindOf(path)];
    let inHunk = false;
    for (const line of patch.split("\n")) {
      if (line.startsWith("@@")) inHunk = true;
      else if (!inHunk || line.slice(1).trim() === "") continue;
      else if (line.startsWith("+")) lines.added += 1;
      else if (line.startsWith("-")) lines.removed += 1;
    }
  }
  return size;
}

const Manifest = z.object({
  dependencies: z.record(z.string(), z.unknown()).default({}),
  devDependencies: z.record(z.string(), z.unknown()).default({}),
  optionalDependencies: z.record(z.string(), z.unknown()).default({}),
  peerDependencies: z.record(z.string(), z.unknown()).default({}),
});
const namesIn = (text: string): Set<string> => {
  const parsed = Manifest.safeParse(JSON.parse(text));
  return new Set(parsed.success ? Object.values(parsed.data).flatMap((d) => Object.keys(d)) : []);
};

/** Packages that a changed `package.json` in `root` names and the snapshot didn't. */
export async function addedDependencies(
  root: string,
  patches: readonly Patch[],
): Promise<string[]> {
  const added = new Set<string>();
  const base = patches.length > 0 ? await snapshotCommit(root) : "";
  for (const { path } of patches) {
    if (!/(^|\/)package\.json$/.test(path) || !existsSync(join(root, path))) continue;
    const before = await runTool("git", ["-C", root, "show", `${base}:${path}`], {
      timeoutMs: 60_000,
    });
    const known = before.code === 0 ? namesIn(before.stdout) : new Set<string>();
    try {
      for (const name of namesIn(readFileSync(join(root, path), "utf8"))) {
        if (!known.has(name)) added.add(name);
      }
    } catch {
      added.add(`${path} can't be read`);
    }
  }
  return [...added].sort();
}

const TestReport = z.object({
  testResults: z.array(z.object({ name: z.string(), status: z.string() })),
});
const RELATED_TIMEOUT_MS = 8 * 60_000;

/** Test files of `args` that fail; null when the run said nothing in time. */
async function failingTests(root: string, args: string[]): Promise<string[] | null> {
  const dir = await mkdtemp(join(tmpdir(), "agent-rishi-golden-tests-"));
  const out = join(dir, "report.json");
  try {
    await runTool(
      "pnpm",
      ["exec", "vitest", ...args, "--maxWorkers=3", "--reporter=json", `--outputFile=${out}`],
      { cwd: root, timeoutMs: RELATED_TIMEOUT_MS, env: { ...process.env, CI: "1" } },
    );
    const { testResults } = TestReport.parse(JSON.parse(readFileSync(out, "utf8")));
    return testResults
      .filter((t) => t.status === "failed")
      .map((t) => relative(root, t.name).replaceAll("\\", "/"));
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The project's own tests that the change broke: of those in the changed packages that reach a
 * changed file, the ones that fail twice with the change and pass without it. Null when that
 * couldn't be found out. It undoes the change in `root`, so nothing may read that afterwards.
 */
export async function regressions(
  root: string,
  patches: readonly Patch[],
  hidden: ReadonlySet<string>,
): Promise<string[] | null> {
  const changed = patches.map((p) => p.path).filter((p) => kindOf(p) === "production");
  const files = changed.filter((p) => existsSync(join(root, p)));
  if (files.length === 0) return [];
  const folders = new Set(files.map((f) => f.split("/").slice(0, 2).join("/")));
  const projects = [...folders].flatMap((folder) => {
    const manifest = join(root, folder, "package.json");
    if (!existsSync(manifest)) return [];
    const { name } = z
      .object({ name: z.string() })
      .parse(JSON.parse(readFileSync(manifest, "utf8")));
    return [`--project=${name}*`];
  });
  const first = await failingTests(root, ["related", ...files, "--run", ...projects]);
  const suspects = first?.filter((f) => !hidden.has(f));
  if (!suspects?.length) return suspects ?? null;
  const again = await failingTests(root, ["run", ...suspects]);
  if (!again?.length) return again;
  const stash = await runTool("git", ["-C", root, "stash", "push", "-u", "-q"], {
    timeoutMs: 120_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Golden task",
      GIT_AUTHOR_EMAIL: "golden-task@agent-rishi.invalid",
      GIT_COMMITTER_NAME: "Golden task",
      GIT_COMMITTER_EMAIL: "golden-task@agent-rishi.invalid",
    },
  });
  if (stash.code !== 0) return null;
  const base = await runTool(
    "git",
    ["-C", root, "checkout", "-q", "--detach", await snapshotCommit(root)],
    { timeoutMs: 120_000 },
  );
  if (base.code !== 0) return null;
  const known = again.filter((f) => existsSync(join(root, f)));
  if (known.length === 0) return [];
  const before = await failingTests(root, ["run", ...known]);
  return before && known.filter((f) => !before.includes(f));
}
