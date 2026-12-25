import { mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hasGitFolder } from "../util/git-head";
import { readSmallFile } from "../util/small-file";
import { markFile, markSandboxed } from "./git-mark";

/** What of a checkout's git data a sandboxed process may write, and what it must not. */
export interface GitPaths {
  /** The folder `.git` is in. */
  checkout?: string;
  /** The repository's own git folder, which its worktrees share. */
  common?: string;
  writable: string[];
  /** Inside the writable ones: what git runs or follows when it is used outside the sandbox. */
  protected: string[];
}

/** The nearest `.git` at or above `cwd`. Git passes over an empty folder of that name. */
function dotGit(cwd: string): { path: string; isFile: boolean } | undefined {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, ".git");
    if (hasGitFolder(dir)) {
      return {
        path: candidate,
        isFile: statSync(candidate, { throwIfNoEntry: false })?.isFile() === true,
      };
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

function firstLine(file: string): string | undefined {
  try {
    // Never waits: an agent can put a pipe there.
    return readSmallFile(file)?.split("\n")[0]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Make a file unless there is one. A missing file can't be kept read-only. */
function hold(file: string, text: string): void {
  try {
    writeFileSync(file, text, { flag: "wx" });
  } catch {
    // It is there, or not ours to write: then it isn't the sandbox's either.
  }
}

/** Make a folder unless there is one, for the same reason. */
function holdFolder(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // Not ours to write: then it isn't the sandbox's either.
  }
}

function samePlace(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Whether the git folder `own`, which the `.git` file `pointer` names, is that checkout's: its own
 * files must say so too. A worktree's folder names the `.git` file, and lies in the repository it
 * shares; a submodule's settings name the work tree. Anyone who can write a checkout can write a
 * `.git` file, and one that names the home would open it.
 */
function isOwnFolder(own: string, common: string, pointer: string): boolean {
  if (!statSync(path.join(common, "objects"), { throwIfNoEntry: false })?.isDirectory())
    return false;
  const back = firstLine(path.join(own, "gitdir"));
  if (back) {
    return (
      samePlace(path.resolve(own, back), pointer) &&
      samePlace(path.join(own, "..", ".."), common) &&
      path.basename(path.dirname(own)) === "worktrees"
    );
  }
  try {
    const settings = readSmallFile(path.join(own, "config"));
    const tree = /^\s*worktree\s*=\s*"?(.+?)"?\s*$/m.exec(settings ?? "")?.[1];
    return (
      tree !== undefined &&
      own === common &&
      samePlace(path.resolve(own, tree), path.dirname(pointer))
    );
  } catch {
    return false;
  }
}

/**
 * The git folders a process in `cwd` needs to commit: the repository's, which for a worktree is
 * in the project's own checkout. Git also runs commands that folder names (hooks, and settings
 * such as `core.fsmonitor`) for whoever uses the repository next, outside the sandbox, so those
 * stay read-only, and so does everything that says which folder is used: a worktree's `.git`
 * file, its `commondir`, the other worktrees' folders and the submodules'. The repository's own
 * folder has no `commondir` or `config.worktree`, and git would follow one made there, so both
 * are put there first, saying what git assumes without them: this folder, and no settings. A
 * folder without a `.git` gets an empty one, which git passes over: the sandbox could make one
 * whose settings git would obey.
 */
export function gitPaths(cwd: string): GitPaths {
  const place = path.join(cwd, ".git");
  holdFolder(place);
  const held = hasGitFolder(cwd) ? [] : [place];
  const found = dotGit(cwd);
  if (!found) return { writable: [], protected: held };
  const checkout = path.dirname(found.path);
  let own = found.path;
  if (found.isFile) {
    const target = /^gitdir:\s*(.+)$/.exec(firstLine(found.path) ?? "")?.[1];
    if (!target) return { checkout, writable: [], protected: [...held, found.path] };
    own = path.resolve(path.dirname(found.path), target);
  }
  const linked = firstLine(path.join(own, "commondir"));
  const common = linked ? path.resolve(own, linked) : own;
  if (found.isFile ? !isOwnFolder(own, common, found.path) : own !== common) {
    return { checkout, writable: [], protected: [...held, found.path] };
  }
  const folders = ["hooks", "worktrees", "modules"].map((name) => path.join(common, name));
  for (const dir of folders) holdFolder(dir);
  hold(path.join(common, "commondir"), ".\n");
  hold(path.join(common, "config"), "");
  for (const dir of new Set([common, own])) hold(path.join(dir, "config.worktree"), "");
  markSandboxed(common);
  return {
    checkout,
    common,
    writable: own === common ? [common] : [common, own],
    protected: [
      ...held,
      ...(found.isFile ? [found.path] : []),
      ...folders,
      path.join(common, "config"),
      markFile(common),
      ...[common, own].flatMap((dir) =>
        ["commondir", "gitdir", "config.worktree"].map((name) => path.join(dir, name)),
      ),
    ],
  };
}
