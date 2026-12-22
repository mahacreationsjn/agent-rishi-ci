import { constants, type Dirent, existsSync } from "node:fs";
import { chmod, lstat, open, readdir, rmdir, unlink } from "node:fs/promises";
import { join, relative } from "node:path";
import { CommandError } from "../errors";

/** Error codes Windows returns while another process still holds a file or folder open. */
const IN_USE = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

export const errorCode = (error: unknown): string | undefined =>
  error && typeof error === "object" && "code" in error ? String(error.code) : undefined;

/** Run `op`, retrying briefly (about 1.5s for 5 attempts) while the path is in use. */
export async function retry(op: () => Promise<unknown>, attempts = 5): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await op();
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return;
      if (!code || !IN_USE.has(code) || attempt >= attempts) throw error;
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
}

/** Delete a file or link (never what a link points at); clears the read-only flag if needed. */
function removeFile(path: string): Promise<void> {
  return retry(async () => {
    try {
      await unlink(path);
    } catch (error) {
      if (errorCode(error) !== "EPERM" && errorCode(error) !== "EACCES") throw error;
      // The flag is Windows' own: elsewhere the folder decides, and `chmod` would follow a link.
      if (process.platform !== "win32") throw error;
      await chmod(path, 0o666).catch(() => undefined);
      await unlink(path);
    }
  });
}

async function kind(path: string, entry: Dirent): Promise<"dir" | "other"> {
  if (entry.isSymbolicLink()) return "other";
  if (entry.isDirectory()) return "dir";
  if (entry.isFile()) return "other";
  // Some filesystems don't report entry types; ask for this one.
  const stat = await lstat(path).catch(() => undefined);
  return stat?.isDirectory() && !stat.isSymbolicLink() ? "dir" : "other";
}

/** Linux names a process's open folders here, so a path can start at one. */
const OPEN_FOLDERS = "/proc/self/fd";
const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = constants;

/**
 * Run `work` on the folder `dir`. On Linux it gets a path to the folder it opened, which was no
 * link then and stays that folder when something else takes its name (an agent in the sandbox may
 * still be renaming things). Elsewhere it gets `dir`: agents there run as the user, who can
 * delete the same files anyway.
 */
async function inFolder(dir: string, work: (at: string) => Promise<void>): Promise<void> {
  if (process.platform !== "linux" || !existsSync(OPEN_FOLDERS)) return work(dir);
  const folder = await open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    await work(join(OPEN_FOLDERS, String(folder.fd)));
  } finally {
    await folder.close();
  }
}

/** Run `op`; its error names `path`, not the open folder it went through. */
async function naming(path: string, op: () => Promise<void>): Promise<void> {
  try {
    await op();
  } catch (error) {
    if (error instanceof Error && "path" in error && String(error.path).startsWith(OPEN_FOLDERS)) {
      error.message = error.message.replace(String(error.path), path);
      error.path = path;
    }
    throw error;
  }
}

/**
 * Empty `dir` (`at`: the path to reach it by): files and links are unlinked, real folders are
 * emptied and removed. A symlink or junction is never descended into (Windows reports junctions
 * as links), so nothing outside the tree is touched. Every branch is finished before the first
 * failure is thrown. Folders go one after the other on Linux, where each is held open.
 */
async function emptyDir(dir: string, at: string): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(at, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  const remove = (entry: Dirent) =>
    naming(join(dir, entry.name), async () => {
      const path = join(at, entry.name);
      if ((await kind(path, entry)) !== "dir") return removeFile(path);
      await removeDir(join(dir, entry.name), path);
    });
  const oneByOne = at !== dir;
  const folders = oneByOne ? entries.filter((e) => e.isDirectory()) : [];
  const together = oneByOne ? entries.filter((e) => !e.isDirectory()) : entries;
  const results = await Promise.allSettled(together.map(remove));
  for (const folder of folders) results.push(...(await Promise.allSettled([remove(folder)])));
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

/** Empty and remove the folder `dir` (`at`: the path to reach it by). */
async function removeDir(dir: string, at: string): Promise<void> {
  try {
    await inFolder(at, (inside) => emptyDir(dir, inside));
    await retry(() => rmdir(at));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    // Something else took its name meanwhile: a link or a file, which goes as one.
    if (errorCode(error) !== "ENOTDIR" && errorCode(error) !== "ELOOP") throw error;
    await removeFile(at);
  }
}

/** A short, user-facing error for a failed delete or move of the worktree folder `root`. */
export function deleteFailed(root: string, error: unknown): CommandError {
  const file = error && typeof error === "object" && "path" in error ? String(error.path) : root;
  const where = relative(root, file);
  const code = errorCode(error);
  if (code && IN_USE.has(code)) {
    const what = where ? `A file in the worktree is in use (${where})` : "The worktree is in use";
    return new CommandError(
      "worktree_in_use",
      `${what}. Close whatever is using it (a terminal, dev server or editor), then try again.`,
    );
  }
  const reason = error instanceof Error ? error.message : String(error);
  return new CommandError("remove_failed", `Could not delete ${where || root}: ${reason}`);
}

/**
 * Delete a worktree folder without ever following a symlink or junction out of it.
 *
 * `git worktree remove` can't be trusted with this on Windows: Git treats junctions as
 * folders, so it deletes the contents of whatever a live junction points at, and it stops at
 * a dangling one with "Directory not empty". In a pnpm install the packages are deleted before
 * the junctions that point at them, so it fails halfway, after removing `.git`. Node's
 * recursive `rm` is no better here: on Windows it waits for as long as a file stays locked.
 *
 * A worktree's `.git` file goes first, so a delete that a locked file interrupts leaves an orphan folder the
 * next attempt cleans up (never a damaged worktree that looks dirty). Each locked entry is
 * retried for about 1.5s, then this throws `worktree_in_use`.
 */
export async function deleteTree(root: string): Promise<void> {
  try {
    const stat = await lstat(root).catch(() => undefined);
    if (!stat) return;
    if (stat.isSymbolicLink() || !stat.isDirectory()) return await removeFile(root);
    const git = await lstat(join(root, ".git")).catch(() => undefined);
    // A clone's `.git` is a folder, and goes with the rest.
    if (git && !git.isDirectory()) await removeFile(join(root, ".git"));
    await removeDir(root, root);
  } catch (error) {
    throw deleteFailed(root, error);
  }
}
