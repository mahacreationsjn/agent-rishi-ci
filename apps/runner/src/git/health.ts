import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { copyFile, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  DamagedOwnRef,
  DamagedUserItem,
  DamagedWorktree,
  RepoFetchAfterRepair,
  RepoHealthReport,
  RunnerCommandOf,
} from "@agent-rishi/contracts";
import { isManagedWorktreePath } from "../workspace/trash";
import { git, gitOk, gitText } from "./exec";
import { classifyFetchError, fetchErrorText } from "./fetch-error";
import {
  inspectCommandFor,
  missingObjects,
  type RefEntry,
  readPackedRefs,
  userItemKind,
  walkLooseRefs,
} from "./health-refs";

const OWN_REF_PREFIX = "refs/agent-rishi/";
const WORKTREE_ADMIN_FILES = ["HEAD", "gitdir", "commondir", "index"] as const;

/** Fsync a file path best-effort (ignores platforms/filesystems that reject directory fsync). */
async function fsyncPath(path: string): Promise<void> {
  const fh = await open(path, "r").catch(() => null);
  if (!fh) return;
  try {
    await fh.sync().catch(() => undefined);
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * Move a damaged loose ref file under `refs/agent-rishi/` into Agent Rishi's quarantine folder.
 * Never deletes the file: falls back to copy + fsync + unlink across drives/filesystems.
 */
async function moveRefToQuarantine(
  sourceFile: string,
  quarantineRoot: string,
  repoHash: string,
  stamp: string,
  ref: string,
): Promise<string> {
  const dest = join(quarantineRoot, repoHash, stamp, ...ref.split("/"));
  await mkdir(dirname(dest), { recursive: true });
  try {
    await rename(sourceFile, dest);
    await fsyncPath(dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EXDEV" && code !== "EPERM" && code !== "EACCES") throw err;
    await copyFile(sourceFile, dest);
    await fsyncPath(dest);
    await unlink(sourceFile);
  }
  return dest;
}

/** Inspect a worktree admin dir (`<commonDir>/worktrees/<name>`) for empty metadata files. */
function checkWorktrees(
  commonDir: string,
  home: string,
  extraPaths: readonly string[],
): { checked: number; damaged: DamagedWorktree[] } {
  const damaged: DamagedWorktree[] = [];
  const seen = new Set<string>();
  let checked = 0;

  const inspectAdminDir = (adminDir: string, worktreePath: string) => {
    const key = resolve(worktreePath);
    if (seen.has(key)) return;
    seen.add(key);
    checked++;
    const emptyFiles: string[] = [];
    for (const name of WORKTREE_ADMIN_FILES) {
      const file = join(adminDir, name);
      if (!existsSync(file)) continue;
      try {
        if (statSync(file).size === 0) emptyFiles.push(name);
      } catch {
        // unreadable; leave alone
      }
    }
    if (emptyFiles.length > 0) {
      damaged.push({
        path: worktreePath,
        emptyFiles,
        managed: isManagedWorktreePath(home, worktreePath),
      });
    }
  };

  const wtRoot = join(commonDir, "worktrees");
  if (existsSync(wtRoot)) {
    for (const entry of readdirSync(wtRoot)) {
      const adminDir = join(wtRoot, entry);
      let isDir = false;
      try {
        isDir = statSync(adminDir).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      let wtPath = adminDir;
      const gitdirFile = join(adminDir, "gitdir");
      if (existsSync(gitdirFile)) {
        try {
          const text = readFileSync(gitdirFile, "utf8").trim();
          if (text) wtPath = dirname(resolve(text));
        } catch {
          // keep adminDir as label
        }
      }
      inspectAdminDir(adminDir, wtPath);
    }
  }

  for (const path of extraPaths) {
    const dotGit = join(path, ".git");
    if (!existsSync(dotGit)) continue;
    try {
      const st = statSync(dotGit);
      if (st.isFile() && st.size === 0) {
        const key = resolve(path);
        if (!seen.has(key)) {
          seen.add(key);
          checked++;
          damaged.push({
            path,
            emptyFiles: [".git"],
            managed: isManagedWorktreePath(home, path),
          });
        }
      }
    } catch {
      // ignore
    }
  }

  return { checked, damaged };
}

/**
 * Inspect a repository after an unclean stop (`git.checkHealth`).
 * - Read-only on everything outside `refs/agent-rishi/`.
 * - When `repair` is true, moves damaged loose refs under `refs/agent-rishi/` into
 *   `quarantineDir` (never deleting them).
 * - Optionally retries `git fetch origin` once own damaged refs were moved aside.
 */
export async function checkRepoHealth(
  cmd: RunnerCommandOf<"git.checkHealth">,
  home: string,
): Promise<RepoHealthReport> {
  const started = performance.now();
  const repoPath = resolve(cmd.repoPath);
  const commonDir = resolve(
    await gitText(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  const gitDir = resolve(
    await gitText(repoPath, ["rev-parse", "--path-format=absolute", "--git-dir"]),
  );

  const looseRefs: RefEntry[] = [];
  walkLooseRefs(commonDir, "refs/agent-rishi", looseRefs);
  walkLooseRefs(commonDir, "refs/heads", looseRefs);
  walkLooseRefs(commonDir, "refs/tags", looseRefs);
  walkLooseRefs(commonDir, "refs/remotes", looseRefs);

  const packedRefs = readPackedRefs(commonDir);
  const allRefs = [...looseRefs, ...packedRefs];
  const oids = allRefs.flatMap((r) => (r.oid ? [r.oid] : []));
  const missing = await missingObjects(repoPath, oids);

  const damagedOwnRefs: DamagedOwnRef[] = [];
  const damagedUserItems: DamagedUserItem[] = [];
  const quarantineRoot = resolve(cmd.quarantineDir ?? join(home, "quarantine", "git-refs"));
  const repoHash = createHash("sha256").update(repoPath).digest("hex").slice(0, 12);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  for (const entry of allRefs) {
    let reason = entry.reason;
    let detail = entry.detail;
    if (!reason && entry.oid && missing.has(entry.oid)) {
      reason = "missing_object";
      detail = missing.get(entry.oid);
    }
    if (!reason) continue;

    if (entry.ref.startsWith(OWN_REF_PREFIX)) {
      let movedTo: string | null = null;
      if (cmd.repair && !entry.packed) {
        movedTo = await moveRefToQuarantine(entry.file, quarantineRoot, repoHash, stamp, entry.ref);
      }
      damagedOwnRefs.push({
        ref: entry.ref,
        reason,
        detail: detail ?? reason,
        movedTo,
      });
    } else {
      const kind = entry.packed ? "packed_ref" : userItemKind(entry.ref);
      damagedUserItems.push({
        kind,
        name: entry.ref,
        reason,
        detail: detail ?? reason,
        inspectCommand: inspectCommandFor(kind, entry.ref),
      });
    }
  }

  // Strictly read-only checks on HEAD and index.
  const headFile = join(gitDir, "HEAD");
  if (existsSync(headFile) && statSync(headFile).size === 0) {
    damagedUserItems.push({
      kind: "head",
      name: "HEAD",
      reason: "empty",
      detail: "HEAD file is 0 bytes",
      inspectCommand: inspectCommandFor("head", "HEAD"),
    });
  }
  const indexFile = join(gitDir, "index");
  if (existsSync(indexFile) && statSync(indexFile).size === 0) {
    damagedUserItems.push({
      kind: "index",
      name: ".git/index",
      reason: "empty",
      detail: "index file is 0 bytes",
      inspectCommand: inspectCommandFor("index", ".git/index"),
    });
  }

  const worktrees = checkWorktrees(commonDir, home, cmd.worktreePaths ?? []);

  let fetchAfterRepair: RepoFetchAfterRepair = "not_run";
  let fetchError: string | null = null;
  const repairedAny = damagedOwnRefs.some((r) => r.movedTo !== null);
  if (cmd.fetchAfterRepair && repairedAny) {
    const hasOrigin = await gitOk(repoPath, ["remote", "get-url", "origin"]);
    if (!hasOrigin) {
      fetchAfterRepair = "no_origin";
    } else {
      try {
        await git(repoPath, ["fetch", "--prune", "--no-recurse-submodules", "origin"], {
          timeoutMs: 120_000,
        });
        fetchAfterRepair = "ok";
      } catch (err) {
        const msg = fetchErrorText(err);
        fetchAfterRepair = classifyFetchError(msg);
        fetchError = msg;
      }
    }
  }

  const ok =
    damagedOwnRefs.length === 0 &&
    damagedUserItems.length === 0 &&
    worktrees.damaged.length === 0 &&
    fetchAfterRepair !== "damaged";

  return {
    repoPath,
    ok,
    checkedRefs: allRefs.length,
    checkedWorktrees: worktrees.checked,
    damagedOwnRefs,
    damagedUserItems,
    damagedWorktrees: worktrees.damaged,
    fetchAfterRepair,
    fetchError,
    durationMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
