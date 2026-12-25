import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  read,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { WorkspaceFsError } from "./workspace-guard";

/**
 * Reading a file after its path was checked. An agent works in the same folders, so between the
 * check and the read it can swap the file, or a folder above it, for a link to something the
 * check would have refused. These open the checked path once, make sure the open file is still
 * the one at that path with no link in the way, and read only from what was opened.
 */

const CHUNK = 1024 * 1024;

/** Whether two real paths are the same one, however this system treats case. */
export const samePath = (a: string, b: string) =>
  process.platform === "win32" || process.platform === "darwin"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;

/** What a path that led somewhere else than when it was checked is refused with. */
export const changed = () =>
  new WorkspaceFsError("not_found", "The file changed while it was being checked; try again");

/** Rounds of looking the path up again, where the system can't say where an open file is. */
const LOOKUPS = 4;

/** Refuse `fd` unless it is the file at `real`, reached through no link. */
function assertAt(fd: number, real: string, opened: { ino: bigint; dev: bigint }): void {
  if (process.platform === "linux") {
    let at: string | undefined;
    try {
      at = readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      // No /proc here: by path, as elsewhere.
    }
    if (at !== undefined) {
      if (at !== real) throw changed();
      return;
    }
  }
  // Two lookups can each hit another moment of a folder swapped back and forth, so several.
  for (let i = 0; i < LOOKUPS; i++) {
    if (!samePath(realpathSync.native(real), real)) throw changed();
    const now = lstatSync(real, { bigint: true, throwIfNoEntry: false });
    if (!now || now.ino !== opened.ino || now.dev !== opened.dev) throw changed();
  }
}

/**
 * Open `real`, a path already resolved with `realpathSync.native`, for reading. Refuses a path
 * that goes through a link now, and anything but a regular file. The caller closes `fd`.
 */
export function openRealFile(real: string): { fd: number; sizeBytes: number } {
  let fd: number;
  try {
    // Non-blocking, so a named pipe put in the file's place can't hang the process.
    fd = openSync(
      real,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") throw changed();
    throw error;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) throw new WorkspaceFsError("not_a_file", "Not a file");
    assertAt(fd, real, opened);
    return { fd, sizeBytes: Number(opened.size) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** The whole of `real` (see `openRealFile`), or `too_large` past `maxBytes`. */
export function readRealFile(real: string, maxBytes: number): Buffer {
  const { fd, sizeBytes } = openRealFile(real);
  try {
    if (sizeBytes > maxBytes) throw new WorkspaceFsError("too_large", "The file is too large");
    const bytes = Buffer.alloc(sizeBytes);
    let read = 0;
    while (read < sizeBytes) {
      const got = readSync(fd, bytes, read, sizeBytes - read, read);
      if (got === 0) break;
      read += got;
    }
    return bytes.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/**
 * Copy `real` (see `openRealFile`) to `dest`, a new file only this user can read, chunk by chunk
 * without holding up anything else. `too_large` past `maxBytes`, also when it grows meanwhile.
 */
export async function copyRealFile(real: string, dest: string, maxBytes: number): Promise<void> {
  const { fd, sizeBytes } = openRealFile(real);
  try {
    if (sizeBytes > maxBytes) throw new WorkspaceFsError("too_large", "The file is too large");
    const out = await open(dest, "wx", 0o600);
    try {
      const chunk = Buffer.alloc(Math.min(CHUNK, Math.max(1, sizeBytes)));
      let at = 0;
      while (at < sizeBytes) {
        const length = Math.min(chunk.length, sizeBytes - at);
        const got = await new Promise<number>((resolve, reject) =>
          read(fd, chunk, 0, length, at, (error, n) => (error ? reject(error) : resolve(n))),
        );
        if (got === 0) break;
        await out.writeFile(chunk.subarray(0, got));
        at += got;
      }
    } finally {
      await out.close();
    }
  } finally {
    closeSync(fd);
  }
}
