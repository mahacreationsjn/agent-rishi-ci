import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { readSmallFile } from "./small-file";

/**
 * The text of a file in a git folder. An agent can write in its checkout, so what has that name may
 * be a pipe, whose reader would wait forever: anything but a small regular file throws.
 */
function gitText(file: string): string {
  const text = readSmallFile(file);
  if (typeof text !== "string") throw new Error(`${file} can't be read`);
  return text;
}

/**
 * Whether `dir` has a `.git` of its own. An empty folder of that name is none, for git as well:
 * the agent sandbox puts one where a repository could be made (`../sandbox/git.ts`).
 */
export function hasGitFolder(dir: string): boolean {
  const marker = path.join(dir, ".git");
  try {
    if (!statSync(marker).isDirectory()) return true;
    return readdirSync(marker).length > 0;
  } catch {
    // One that is there but can't be read still counts.
    return existsSync(marker);
  }
}

/**
 * The root of the repository `dir` is in, as `git rev-parse --show-toplevel` prints it with no
 * `GIT_DIR` or `GIT_WORK_TREE` set: the nearest folder up from `dir` (itself included) holding a
 * `.git` folder or file. Undefined when there is none, or the `.git` file there points nowhere
 * (git then fails and prints nothing). Reads the disk only; never runs git.
 */
export function gitTopLevel(dir: string): string | undefined {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    const marker = path.join(at, ".git");
    if (hasGitFolder(at)) {
      try {
        if (statSync(marker).isDirectory()) return at;
        return /^gitdir:\s*\S/m.test(gitText(marker)) ? at : undefined;
      } catch {
        return undefined;
      }
    }
    if (path.dirname(at) === at) return undefined;
  }
}

/**
 * The checkout `dir` is in: its folder, its own git folder (a worktree has one inside the
 * repository's) and the repository's. Undefined when there is none. Reads files only.
 */
export function gitFolders(
  dir: string,
): { checkout: string; own: string; common: string } | undefined {
  const checkout = gitTopLevel(dir);
  if (!checkout) return undefined;
  try {
    let own = path.join(checkout, ".git");
    if (statSync(own).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(gitText(own))?.[1]?.trim();
      if (!pointer) return undefined;
      own = path.resolve(checkout, pointer);
    }
    const linked = path.join(own, "commondir");
    const common = existsSync(linked) ? path.resolve(own, gitText(linked).trim()) : own;
    return { checkout, own, common };
  } catch {
    return undefined;
  }
}

/**
 * The branch checked out in the repository at `dir` (its `.git` folder, or the `gitdir:` a
 * worktree's `.git` file points to), read straight from `HEAD`. Undefined when detached, when
 * `dir` is not a repository root, or on any error. Reads files only; never runs git.
 */
export function currentGitBranch(dir: string): string | undefined {
  try {
    const marker = path.join(dir, ".git");
    let gitDir = marker;
    if (statSync(marker).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(gitText(marker))?.[1]?.trim();
      if (!pointer) return undefined;
      gitDir = path.resolve(dir, pointer);
    }
    const head = gitText(path.join(gitDir, "HEAD")).trim();
    return /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * The branch on the remote that `branch` follows, as the repository at `dir` has it set
 * (`branch.<name>.merge`). Undefined when it follows none, or on any error. Reads files only.
 */
export function upstreamBranch(dir: string, branch: string): string | undefined {
  try {
    const marker = path.join(dir, ".git");
    let gitDir = marker;
    if (statSync(marker).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(gitText(marker))?.[1]?.trim();
      if (!pointer) return undefined;
      gitDir = path.resolve(dir, pointer);
    }
    // A worktree shares the settings of the repository it belongs to.
    const common = path.join(gitDir, "commondir");
    if (existsSync(common)) gitDir = path.resolve(gitDir, gitText(common).trim());
    let section = "";
    for (const line of gitText(path.join(gitDir, "config")).split(/\r?\n/)) {
      const header = /^\s*\[(.*)\]\s*$/.exec(line)?.[1];
      if (header !== undefined) section = header;
      else if (section === `branch "${branch}"`) {
        const merge = /^\s*merge\s*=\s*refs\/heads\/(.+?)\s*$/.exec(line)?.[1];
        if (merge) return merge;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}
