import { closeSync, constants, fstatSync, openSync, readSync, type Stats, statSync } from "node:fs";

/** The most a settings or policy file is read; real ones are a few kilobytes. */
export const MAX_FILE_BYTES = 1024 * 1024;

/**
 * The text of a small regular file: undefined when nothing is there, null when it can't be read
 * safely. The worktree is the agent's (or a merged change's), so a name may be a symlink to a
 * device (`/dev/zero`, which reports size 0), a FIFO (opening one waits for a writer) or a folder:
 * only a regular file, followed through symlinks, of at most `max` bytes is opened, and at most
 * that much of it is read. Never throws.
 */
export function readSmallFile(file: string, max = MAX_FILE_BYTES): string | null | undefined {
  let stats: Stats;
  try {
    stats = statSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
  if (!stats.isFile() || stats.size > max) return null;
  let fd: number | undefined;
  try {
    // Non-blocking where the OS has it: a FIFO swapped in after the check can't hang the open.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    // Checked again on what was opened: the name may have changed since.
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > max) return null;
    const buffer = Buffer.alloc(opened.size);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
