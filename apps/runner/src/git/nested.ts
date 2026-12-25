import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { type GitOptions, git, gitText, splitNul } from "./exec";

/**
 * Repositories inside a checkout that its index names (submodules, and any an agent made and
 * staged). `git status` and `git add` start another git in each to see whether its files changed,
 * and that one obeys the settings there: a filter or a file monitor the agent wrote would run. So
 * the runner's git never goes into one by itself; what counts of it is the commit it is on.
 */

/** Keeps `git status` and `git diff` out of them, also where `.gitmodules` says otherwise. */
export const STAY_OUT = "--ignore-submodules=dirty";

/** The paths (from `cwd`) of those that are there, in the index the options name. */
export async function nestedRepositories(cwd: string, opts: GitOptions = {}): Promise<string[]> {
  const { stdout } = await git(cwd, ["ls-files", "--stage", "-z"], opts);
  const found: string[] = [];
  for (const entry of splitNul(stdout)) {
    if (!entry.startsWith("160000 ")) continue;
    const path = entry.slice(entry.indexOf("\t") + 1);
    const folder = await lstat(join(cwd, path)).catch(() => undefined);
    const marker = await lstat(join(cwd, path, ".git")).catch(() => undefined);
    if (folder?.isDirectory() && marker) found.push(path);
  }
  return found;
}

/** `git add -A` for `paths` (default: everything), without entering a nested repository. */
export async function addAll(
  cwd: string,
  opts: GitOptions = {},
  paths: readonly string[] = ["."],
): Promise<void> {
  const asked = (path: string) =>
    paths.some((p) => {
      const spec = p.replace(/\/+$/, "");
      return spec === "." || spec === path || path.startsWith(`${spec}/`);
    });
  const nested = (await nestedRepositories(cwd, opts)).filter(asked);
  const rest = paths.filter((p) => !nested.includes(p.replace(/\/+$/, "")));
  if (rest.length > 0) {
    const without = nested.map((path) => `:(exclude,literal)${path}`);
    await git(cwd, ["add", "-A", "--", ...rest, ...without], opts);
  }
  const commits: string[] = [];
  for (const path of nested) {
    const at = join(cwd, path);
    const commit = await gitText(at, ["rev-parse", "--verify", "--quiet", "HEAD"], {
      untrusted: true,
    }).catch(() => "");
    if (commit) commits.push(`160000 ${commit}\t${path}\0`);
  }
  if (commits.length > 0) {
    await git(cwd, ["update-index", "-z", "--index-info"], { ...opts, input: commits.join("") });
  }
}
