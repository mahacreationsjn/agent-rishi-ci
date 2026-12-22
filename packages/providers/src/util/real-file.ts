import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { WorkspaceFsError } from "./workspace-guard";

/**
 * Reading a file after its path was checked. An agent works in the same folders, so between the
 * check and the read it can swap the file, or a folder above it, for a link to something the
 * check would have refused. These open the checked path once, make sure the open file is still
 * the one at that path with no link in the way, and read only from what was opened.
 */

const CHUNK = 1024 * 1024;

const same = (a: string, b: string) =>
  process.platform === "win32" || process.platform === "darwin"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;

const changed = () =>
  new WorkspaceFsError("not_found", "The file changed while it was being checked; try again");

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
    const now = lstatSync(real, { bigint: true, throwIfNoEntry: false });
    if (!now || now.ino !== opened.ino || now.dev !== opened.dev) throw changed();
    if (!same(realpathSync.native(real), real)) throw changed();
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

/** Copy `real` (see `openRealFile`) to `dest`, a new file only this user can read. */
export function copyRealFile(real: string, dest: string): void {
  const { fd, sizeBytes } = openRealFile(real);
  try {
    const out = openSync(dest, "wx", 0o600);
    try {
      const chunk = Buffer.alloc(Math.min(CHUNK, Math.max(1, sizeBytes)));
      let at = 0;
      while (at < sizeBytes) {
        const got = readSync(fd, chunk, 0, Math.min(chunk.length, sizeBytes - at), at);
        if (got === 0) break;
        let put = 0;
        while (put < got) put += writeSync(out, chunk, put, got - put);
        at += got;
      }
    } finally {
      closeSync(out);
    }
  } finally {
    closeSync(fd);
  }
}
