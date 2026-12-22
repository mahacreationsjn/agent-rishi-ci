import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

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

const NONE: GitPaths = { writable: [], protected: [] };

/** The nearest `.git` at or above `cwd`. */
function dotGit(cwd: string): { path: string; isFile: boolean } | undefined {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, ".git");
    const stat = statSync(candidate, { throwIfNoEntry: false });
    if (stat) return { path: candidate, isFile: stat.isFile() };
    if (path.dirname(dir) === dir) return undefined;
  }
}

function firstLine(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").split("\n")[0]?.trim() || undefined;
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

/**
 * The git folders a process in `cwd` needs to commit: the repository's, which for a worktree is
 * in the project's own checkout. Git also runs commands that folder names (hooks, and settings
 * such as `core.fsmonitor`) for whoever uses the repository next, outside the sandbox, so those
 * stay read-only, and so does everything that says which folder is used: a worktree's `.git`
 * file, its `commondir`, the other worktrees' folders and the submodules'. The repository's own
 * folder has no `commondir` or `config.worktree`, and git would follow one made there, so both
 * are put there first, saying what git assumes without them: this folder, and no settings.
 */
export function gitPaths(cwd: string): GitPaths {
  const found = dotGit(cwd);
  if (!found) return NONE;
  const checkout = path.dirname(found.path);
  let own = found.path;
  if (found.isFile) {
    const target = /^gitdir:\s*(.+)$/.exec(firstLine(found.path) ?? "")?.[1];
    if (!target) return { checkout, writable: [], protected: [found.path] };
    own = path.resolve(path.dirname(found.path), target);
  }
  const linked = firstLine(path.join(own, "commondir"));
  const common = linked ? path.resolve(own, linked) : own;
  const hooks = path.join(common, "hooks");
  try {
    // A missing folder can't be kept read-only, and the sandbox could then make it.
    mkdirSync(hooks, { recursive: true });
  } catch {
    // Not ours to write: then it isn't the sandbox's either.
  }
  hold(path.join(common, "commondir"), ".\n");
  for (const dir of new Set([common, own])) hold(path.join(dir, "config.worktree"), "");
  return {
    checkout,
    common,
    writable: own === common ? [common] : [common, own],
    protected: [
      ...(found.isFile ? [found.path] : []),
      hooks,
      path.join(common, "config"),
      path.join(common, "worktrees"),
      path.join(common, "modules"),
      ...[common, own].flatMap((dir) =>
        ["commondir", "gitdir", "config.worktree"].map((name) => path.join(dir, name)),
      ),
    ],
  };
}
