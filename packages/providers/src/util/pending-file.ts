import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { changed, samePath } from "./real-file";
import { replaceFile } from "./replace-file";

/**
 * Writing a file into a folder whose path was checked. An agent works in the same folders, so it
 * can swap one for a link while Agent Rishi writes, and the file would land wherever that leads.
 * The folder is therefore held while the file is written beside its place and moved there:
 * - Linux: opened from the root down, no link followed, and used through its descriptor;
 * - Windows: a folder with an open file in it can't be renamed or removed, so once the new file
 *   is open and its folder checked, the path stays what it was;
 * - macOS has neither, so there the path is checked again right before the file is moved.
 */
export interface PendingFile {
  /** The new file, open for writing. */
  readonly fd: number;
  /** Move it into place, over what is there unless `replace` is false (then `EEXIST`). */
  commit(opts?: { replace?: boolean }): void;
  /** Remove it. Nothing happens after a commit. */
  discard(): void;
}

interface HeldFolder {
  /** Leads to the held folder, whatever its name leads to by now. */
  path: string;
  check(): void;
  close(): void;
}

const DESCRIPTORS = "/proc/self/fd";

/** Open `dir`, a folder and no link; made first when `create`. */
function openFolder(dir: string, create: boolean): number {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  try {
    return openSync(dir, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && create) {
      mkdirSync(dir);
      return openFolder(dir, false);
    }
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") throw changed();
    throw error;
  }
}

function holdByDescriptor(realRoot: string, folder: string, create: boolean): HeldFolder {
  let fd = openFolder(realRoot, false);
  const at = () => readlinkSync(`${DESCRIPTORS}/${fd}`);
  try {
    if (at() !== realRoot) throw changed();
    for (const part of relative(realRoot, folder).split(sep).filter(Boolean)) {
      const next = openFolder(`${DESCRIPTORS}/${fd}/${part}`, create);
      closeSync(fd);
      fd = next;
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return {
    path: `${DESCRIPTORS}/${fd}`,
    check: () => {
      if (at() !== folder) throw changed();
    },
    close: () => closeSync(fd),
  };
}

function holdByPath(folder: string, create: boolean): HeldFolder {
  if (create) mkdirSync(folder, { recursive: true });
  return {
    path: folder,
    check: () => {
      if (!samePath(realpathSync.native(folder), folder)) throw changed();
    },
    close: () => {},
  };
}

/**
 * A new file that will be `name` in `folder`, a real path inside `realRoot` (both without links
 * when they were checked). `createDirs` makes the folders that are missing.
 */
export function createPending(
  realRoot: string,
  folder: string,
  name: string,
  opts: { createDirs?: boolean } = {},
): PendingFile {
  const create = opts.createDirs === true;
  const held =
    process.platform === "linux" && existsSync(DESCRIPTORS)
      ? holdByDescriptor(realRoot, folder, create)
      : holdByPath(folder, create);
  const temp = join(held.path, `.${name}.agent-rishi-${randomBytes(4).toString("hex")}`);
  let fd: number;
  try {
    fd = openSync(temp, "wx");
  } catch (error) {
    held.close();
    throw error;
  }
  let open = true;
  const end = (landed: boolean) => {
    open = false;
    closeSync(fd);
    try {
      if (!landed) rmSync(temp, { force: true });
    } finally {
      held.close();
    }
  };
  try {
    held.check();
  } catch (error) {
    end(false);
    throw error;
  }
  return {
    fd,
    commit: ({ replace = true } = {}) => {
      if (!open) throw changed();
      let landed = false;
      try {
        held.check();
        const target = join(held.path, name);
        if (replace) {
          replaceFile(temp, target);
          landed = true;
        } else {
          linkSync(temp, target);
        }
      } finally {
        end(landed);
      }
    },
    discard: () => {
      if (open) end(false);
    },
  };
}
