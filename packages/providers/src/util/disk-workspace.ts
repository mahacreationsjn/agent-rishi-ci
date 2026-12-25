import {
  closeSync,
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  FS_CHUNK_MAX_BYTES,
  FS_LIST_MAX_ENTRIES,
  type SessionFileEntry,
} from "@agent-rishi/contracts";
import { createPending, type PendingFile } from "./pending-file";
import { changed, openRealFile } from "./real-file";
import {
  assertWorkspaceReadable,
  assertWorkspaceWritable,
  isRunnerState,
  WorkspaceFsError,
  workspaceRelative,
  workspaceRoot,
  workspaceTarget,
} from "./workspace-guard";

/** Skipped wherever they appear (a worktree has a `.git` file, not a folder). */
const SKIP = new Set([".git", "node_modules"]);

/** `fs.stat` of a workspace path. */
export type DiskStat =
  | { exists: false }
  | {
      exists: true;
      kind: "file" | "dir" | "other";
      sizeBytes: number;
      mtimeMs: number;
      realPath: string;
    };

/**
 * A workspace folder on this machine's disk, behind the shared guards (`./workspace-guard`).
 * The runner answers `fs.*` and `transfer.*` with it, and the server reads a home-runner
 * session's folder with it, so both sides list, read and refuse alike. `home` is Agent Rishi's data
 * folder on this machine, whose credential files are never read or written.
 */
export class DiskWorkspace {
  readonly realRoot: string;

  constructor(
    readonly root: string,
    private readonly home: string,
  ) {
    this.realRoot = workspaceRoot(root, home);
  }

  /**
   * Files under `start` (default: the root), depth-first, folders first, `.git` and
   * `node_modules` skipped, symlinks listed but not followed, at most `max` entries. Paths are
   * relative to the root, `/`-separated. Agent Rishi's runner state folder, when the root contains
   * it, is left out.
   */
  list(
    start?: string,
    max = FS_LIST_MAX_ENTRIES,
  ): { entries: SessionFileEntry[]; truncated: boolean } {
    const target = start ? workspaceTarget(this.root, this.realRoot, start) : undefined;
    if (target) assertWorkspaceReadable(target.real, this.home);
    const from = target?.target ?? this.root;
    const prefix = start ? workspaceRelative(this.root, from) : "";
    const entries: SessionFileEntry[] = [];
    let truncated = false;
    const walk = (dir: string, prefix: string) => {
      let dirents: Dirent[];
      try {
        dirents = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((a, b) =>
        a.isDirectory() === b.isDirectory()
          ? a.name.localeCompare(b.name)
          : a.isDirectory()
            ? -1
            : 1,
      );
      for (const d of dirents) {
        if (entries.length >= max) {
          truncated = true;
          return;
        }
        if (SKIP.has(d.name)) continue;
        const path = prefix ? `${prefix}/${d.name}` : d.name;
        // The walk follows no links, so the state folder is only ever reached by its own name.
        const state =
          d.name.toLowerCase() === "runner" && isRunnerState(join(dir, d.name), this.home);
        if (state) continue;
        if (d.isDirectory()) {
          entries.push({ path, kind: "dir" });
          walk(join(dir, d.name), path);
        } else {
          let sizeBytes: number | undefined;
          try {
            // A link's own size: following one could reach another machine (a network share).
            sizeBytes = lstatSync(join(dir, d.name)).size;
          } catch {
            sizeBytes = undefined;
          }
          entries.push({ path, kind: "file", ...(sizeBytes === undefined ? {} : { sizeBytes }) });
        }
      }
    };
    walk(from, prefix);
    return { entries, truncated };
  }

  /**
   * What `path` is, by its real path; `exists: false` when it doesn't exist. Refused like a read
   * for Agent Rishi's credential files and runner state.
   */
  stat(path: string): DiskStat {
    const { real } = workspaceTarget(this.root, this.realRoot, path);
    assertWorkspaceReadable(real, this.home);
    if (!existsSync(real)) return { exists: false };
    const info = statSync(real);
    return {
      exists: true,
      kind: info.isFile() ? "file" : info.isDirectory() ? "dir" : "other",
      sizeBytes: info.size,
      mtimeMs: info.mtimeMs,
      realPath: workspaceRelative(this.realRoot, real),
    };
  }

  /** An existing, readable file: its real path and size. */
  readable(path: string): { real: string; sizeBytes: number } {
    const { real } = workspaceTarget(this.root, this.realRoot, path);
    assertWorkspaceReadable(real, this.home);
    if (!existsSync(real)) throw new WorkspaceFsError("not_found", "No such file");
    const info = statSync(real);
    if (!info.isFile()) throw new WorkspaceFsError("not_a_file", "Not a file");
    return { real, sizeBytes: info.size };
  }

  /** Up to `length` bytes of a file from `offset`. */
  read(
    path: string,
    offset = 0,
    length = FS_CHUNK_MAX_BYTES,
  ): { bytes: Buffer; sizeBytes: number; eof: boolean } {
    const { fd, sizeBytes } = openRealFile(this.readable(path).real);
    try {
      const count = Math.max(0, Math.min(length, FS_CHUNK_MAX_BYTES, sizeBytes - offset));
      const bytes = Buffer.alloc(count);
      if (count > 0) readSync(fd, bytes, 0, count, offset);
      return { bytes, sizeBytes, eof: offset + count >= sizeBytes };
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Where a write to `path` lands: a name in a folder, by the folder's real path. Refused when the
   * path as given, what it leads to or that place may not be written. A link of that name is
   * replaced, not followed.
   */
  private landing(path: string): { folder: string; name: string } {
    const { target, real } = workspaceTarget(this.root, this.realRoot, path);
    const { real: folder } = workspaceTarget(this.root, this.realRoot, dirname(target));
    const name = basename(target);
    const places = [
      workspaceRelative(resolve(this.root), target),
      workspaceRelative(this.realRoot, real),
      workspaceRelative(this.realRoot, join(folder, name)),
    ];
    assertWorkspaceWritable(this.realRoot, places, this.home);
    if (existsSync(real) && !statSync(real).isFile()) {
      throw new WorkspaceFsError("not_a_file", "Not a file");
    }
    return { folder, name };
  }

  /**
   * A new file for `path` (its folders made when `createDirs`), put in place by `commit`. Its
   * folder is held until then (`./pending-file`), and the path is checked again.
   */
  create(path: string, createDirs = false): PendingFile {
    const { folder, name } = this.landing(path);
    if (!createDirs && !existsSync(folder)) {
      throw new WorkspaceFsError("not_found", "The folder doesn't exist");
    }
    const file = createPending(this.realRoot, folder, name, { createDirs });
    return {
      fd: file.fd,
      discard: file.discard,
      commit: (opts) => {
        try {
          if (this.landing(path).folder !== folder) throw changed();
        } catch (error) {
          file.discard();
          throw error;
        }
        file.commit(opts);
      },
    };
  }

  /** Write a whole file. */
  write(path: string, bytes: Buffer, createDirs = false): { sizeBytes: number } {
    const file = this.create(path, createDirs);
    try {
      writeFileSync(file.fd, bytes);
    } catch (error) {
      file.discard();
      throw error;
    }
    file.commit();
    return { sizeBytes: bytes.length };
  }
}
