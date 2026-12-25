import { copyFile, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markedCheckout } from "@agent-rishi/providers";
import { CommandError } from "../errors";
import { git, gitText } from "./exec";

/**
 * Run `work` in a new, empty repository that shares the objects of the one at `cwd`. An agent can
 * write the settings of its clone (a proxy, an address to go to instead), and a git process that
 * has a brokered credential must obey none of them.
 */
export async function withCleanRepository<T>(
  cwd: string,
  work: (dir: string) => Promise<T>,
): Promise<T> {
  const common = await gitText(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const format = await gitText(cwd, ["rev-parse", "--show-object-format"]);
  const dir = await mkdtemp(join(tmpdir(), "agent-rishi-git-"));
  try {
    await git(dir, ["init", "-q", "--bare", "--template=", `--object-format=${format}`, dir]);
    await writeFile(join(dir, "objects", "info", "alternates"), `${common}/objects\n`);
    // Which commits of a shallow clone have no parents here.
    await copyFile(join(common, "shallow"), join(dir, "shallow")).catch(() => undefined);
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Take the lock git takes for its settings file. */
async function lock(file: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await (await open(file, "wx")).close();
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 20) {
        throw new CommandError("git_failed", `Could not lock git's settings (${file})`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/**
 * `git config <args>` on the settings of the repository at `cwd`. Where a sandboxed agent works,
 * the file is changed in place: git puts a new one there, and the read-only cover over the old
 * one in the running sandbox would go with it.
 */
export async function setConfig(cwd: string, changes: string[][]): Promise<void> {
  if (!markedCheckout(cwd)) {
    for (const args of changes) await git(cwd, ["config", ...args]);
    return;
  }
  const common = await gitText(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const file = join(common, "config");
  const dir = await mkdtemp(join(tmpdir(), "agent-rishi-git-"));
  await lock(`${file}.lock`);
  try {
    const copy = join(dir, "config");
    await copyFile(file, copy);
    for (const args of changes) await git(dir, ["config", "--file", copy, ...args]);
    const text = await readFile(copy);
    const target = await open(file, "r+");
    try {
      await target.write(text, 0, text.length, 0);
      await target.truncate(text.length);
    } finally {
      await target.close();
    }
  } finally {
    await rm(`${file}.lock`, { force: true });
    await rm(dir, { recursive: true, force: true });
  }
}

/** Delete the local branch `name` and its settings (`git branch -D`), if it is there. */
export async function deleteBranch(repo: string, name: string): Promise<void> {
  if (!markedCheckout(repo)) {
    await git(repo, ["branch", "-D", "--", name]).catch(() => undefined);
    return;
  }
  const ref = `refs/heads/${name}`;
  const used = await gitText(repo, ["worktree", "list", "--porcelain"]).catch(() => "");
  if (used.split(/\r?\n/).includes(`branch ${ref}`)) return;
  await git(repo, ["update-ref", "-d", ref]).catch(() => undefined);
  await setConfig(repo, [["--remove-section", `branch.${name}`]]).catch(() => undefined);
}
