import { isAbsolute, resolve } from "node:path";
import type { FolderSyncOutcome, FolderSyncReason, GitHubRepo } from "@agent-rishi/contracts";
import type { Exec } from "../exec";
import { parseGitHubRemote } from "./detect";
import {
  classifyGitError,
  type FolderGitOptions,
  type FolderTarget,
  folderEntryExists,
  joinFolderPath,
  normalizeFolderTarget,
  normalizeRemoteIdentity,
  runFolderGit,
} from "./folder-sync-exec";
import { sameGithubRepo } from "./reconcile";

export interface FolderSyncCheckContext {
  exec: Exec;
  /** Expected GitHub coordinates for `github` projects, else null. */
  github: GitHubRepo | null;
  /** Normalized `origin` URL of the project's primary folder (for local projects). */
  primaryOriginUrl: string | null;
  /** Returns a reason string when an active session or Agent Rishi process uses this folder. */
  inUseReason: (folder: FolderTarget) => string | null;
  /** Optional test hook invoked right before the pre-merge re-check. */
  beforeMergeCheck?: () => Promise<void> | void;
  /** Optional git/wsl command overrides (tests). */
  gitOpts?: FolderGitOptions;
}

const IN_PROGRESS_MARKERS: ReadonlyArray<[string, string]> = [
  ["MERGE_HEAD", "Merge in progress"],
  ["REBASE_HEAD", "Rebase in progress"],
  ["rebase-merge", "Rebase in progress"],
  ["rebase-apply", "Rebase in progress"],
  ["CHERRY_PICK_HEAD", "Cherry-pick in progress"],
  ["BISECT_LOG", "Bisect in progress"],
  ["REVERT_HEAD", "Revert in progress"],
];

/**
 * Check whether `actualOrigin` matches the project's repository identity.
 * Refuses (returns `false`) whenever no expected identity is known.
 */
export function matchesProjectRepository(
  ctx: Pick<FolderSyncCheckContext, "github" | "primaryOriginUrl">,
  actualOrigin: string,
): boolean {
  if (ctx.github) {
    const parsed = parseGitHubRemote(actualOrigin);
    return parsed !== null && sameGithubRepo(ctx.github, parsed);
  }
  if (!ctx.primaryOriginUrl) return false;
  return normalizeRemoteIdentity(ctx.primaryOriginUrl) === normalizeRemoteIdentity(actualOrigin);
}

/** Read a folder's `origin` URL without matching against an expected repository (primary lookup). */
export async function readFolderOrigin(
  exec: Exec,
  rawFolder: FolderTarget,
  gitOpts?: FolderGitOptions,
): Promise<
  { ok: true; originUrl: string } | { ok: false; reason: FolderSyncReason; message: string }
> {
  const folder = normalizeFolderTarget(rawFolder, gitOpts?.platform ?? process.platform);
  const exists = await folderEntryExists(exec, folder, folder.path, "dir", gitOpts);
  if (!exists) return { ok: false, reason: "missing_folder", message: "Folder not found" };
  const inside = await runFolderGit(exec, folder, ["rev-parse", "--is-inside-work-tree"], {
    ...gitOpts,
    readOnly: true,
  });
  if ("error" in inside) return { ok: false, ...inside.error };
  if (inside.result.code !== 0) {
    const c = classifyGitError(inside.result.stderr);
    return c.reason === "ownership_mismatch"
      ? { ok: false, reason: "ownership_mismatch", message: c.message }
      : { ok: false, reason: "missing_folder", message: "Not a git repository" };
  }
  const remote = await runFolderGit(exec, folder, ["remote", "get-url", "origin"], {
    ...gitOpts,
    readOnly: true,
  });
  if ("error" in remote) return { ok: false, ...remote.error };
  if (remote.result.code !== 0) {
    return { ok: false, reason: "no_origin", message: "No origin remote configured" };
  }
  const originUrl = remote.result.stdout.trim();
  if (!originUrl) return { ok: false, reason: "no_origin", message: "No origin remote configured" };
  return { ok: true, originUrl };
}

/** Verify a folder's repository matches the project (used when adding extra folders and syncing). */
export async function verifyFolderRepository(
  exec: Exec,
  folder: FolderTarget,
  expected: Pick<FolderSyncCheckContext, "github" | "primaryOriginUrl">,
  gitOpts?: FolderGitOptions,
): Promise<
  { ok: true; originUrl: string } | { ok: false; reason: FolderSyncReason; message: string }
> {
  if (!expected.github && !expected.primaryOriginUrl) {
    return {
      ok: false,
      reason: "no_origin",
      message: "Project folder has no origin remote to verify against",
    };
  }
  const origin = await readFolderOrigin(exec, folder, gitOpts);
  if (!origin.ok) return origin;
  if (!matchesProjectRepository(expected, origin.originUrl)) {
    return {
      ok: false,
      reason: "wrong_repository",
      message: "Folder belongs to a different repository",
    };
  }
  return origin;
}

export interface LocalSafetyOk {
  ok: true;
  headSha: string;
  gitDir: string;
  commonDir: string;
  originUrl: string;
  untrackedPaths: string[];
}

export interface LocalSafetyFail {
  ok: false;
  outcome: FolderSyncOutcome;
  reason: FolderSyncReason;
  message: string;
  headSha: string | null;
}

/** Parse `git status --porcelain=v1 -z --untracked-files=all` into tracked count + untracked list. */
export function parsePorcelainV1Z(stdout: string): {
  changedCount: number;
  untrackedPaths: string[];
} {
  const parts = stdout.split("\0");
  let changedCount = 0;
  const untrackedPaths: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (status === "??") {
      untrackedPaths.push(filePath);
    } else {
      changedCount++;
      if (status[0] === "R" || status[0] === "C") i++;
    }
  }
  return { changedCount, untrackedPaths };
}

function resolveGitDirPath(folder: FolderTarget, raw: string): string {
  const trimmed = raw.trim();
  if (folder.kind === "wsl") {
    return trimmed.startsWith("/") ? trimmed : joinFolderPath(folder, folder.path, trimmed);
  }
  return isAbsolute(trimmed) ? trimmed : resolve(folder.path, trimmed);
}

/** Run local safety checks (reused for initial pre-flight AND immediate pre-merge re-check). */
export async function checkLocalSafety(
  ctx: FolderSyncCheckContext,
  rawFolder: FolderTarget,
  defaultBranch: string,
  expectedHeadSha?: string,
): Promise<LocalSafetyOk | LocalSafetyFail> {
  const folder = normalizeFolderTarget(rawFolder, ctx.gitOpts?.platform ?? process.platform);
  const fail = (
    reason: FolderSyncReason,
    message: string,
    headSha: string | null = null,
    outcome: FolderSyncOutcome = "skipped",
  ): LocalSafetyFail => ({ ok: false, outcome, reason, message, headSha });

  const busy = ctx.inUseReason(folder);
  if (busy) return fail("in_use", busy);

  const verified = await verifyFolderRepository(ctx.exec, folder, ctx, ctx.gitOpts);
  if (!verified.ok) {
    const outcome = verified.reason === "ownership_mismatch" ? "failed" : "skipped";
    return fail(verified.reason, verified.message, null, outcome);
  }

  const dirsRes = await runFolderGit(
    ctx.exec,
    folder,
    ["rev-parse", "--git-dir", "--git-common-dir"],
    { ...ctx.gitOpts, readOnly: true },
  );
  if ("error" in dirsRes) return fail(dirsRes.error.reason, dirsRes.error.message, null, "failed");
  if (dirsRes.result.code !== 0) {
    const c = classifyGitError(dirsRes.result.stderr);
    return fail(c.reason, c.message, null, "failed");
  }
  const [rawGitDir = ".git", rawCommonDir = rawGitDir] = dirsRes.result.stdout
    .trim()
    .split(/\r?\n/);
  const gitDir = resolveGitDirPath(folder, rawGitDir);
  const commonDir = resolveGitDirPath(folder, rawCommonDir);

  const headRes = await runFolderGit(ctx.exec, folder, ["rev-parse", "HEAD"], {
    ...ctx.gitOpts,
    readOnly: true,
  });
  const headSha =
    !("error" in headRes) && headRes.result.code === 0 ? headRes.result.stdout.trim() : null;

  const lockPath = joinFolderPath(folder, gitDir, "index.lock");
  if (await folderEntryExists(ctx.exec, folder, lockPath, "any", ctx.gitOpts)) {
    return fail("index_lock", "Git index.lock is present", headSha);
  }
  for (const [marker, label] of IN_PROGRESS_MARKERS) {
    const mPath = joinFolderPath(folder, gitDir, marker);
    if (await folderEntryExists(ctx.exec, folder, mPath, "any", ctx.gitOpts)) {
      return fail("operation_in_progress", label, headSha);
    }
  }

  const branchRes = await runFolderGit(ctx.exec, folder, ["symbolic-ref", "--quiet", "HEAD"], {
    ...ctx.gitOpts,
    readOnly: true,
  });
  if ("error" in branchRes) {
    return fail(branchRes.error.reason, branchRes.error.message, headSha, "failed");
  }
  if (branchRes.result.code !== 0) return fail("detached_head", "Detached HEAD", headSha);
  const currentBranch = branchRes.result.stdout.trim().replace(/^refs\/heads\//, "");
  if (currentBranch !== defaultBranch) {
    return fail(
      "not_on_default_branch",
      `On branch ${currentBranch}, not ${defaultBranch}`,
      headSha,
    );
  }

  if (!headSha) return fail("git_error", "Could not read HEAD commit", null, "failed");
  if (expectedHeadSha && headSha !== expectedHeadSha) {
    return fail("git_error", "HEAD moved during sync; left alone", headSha);
  }

  const statusRes = await runFolderGit(
    ctx.exec,
    folder,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { ...ctx.gitOpts, readOnly: true },
  );
  if ("error" in statusRes) {
    return fail(statusRes.error.reason, statusRes.error.message, headSha, "failed");
  }
  if (statusRes.result.code !== 0) {
    const c = classifyGitError(statusRes.result.stderr);
    return fail(c.reason, c.message, headSha, "failed");
  }
  const { changedCount, untrackedPaths } = parsePorcelainV1Z(statusRes.result.stdout);
  if (changedCount > 0) {
    return fail(
      "uncommitted_changes",
      `${changedCount} changed ${changedCount === 1 ? "file" : "files"}`,
      headSha,
    );
  }

  return { ok: true, headSha, gitDir, commonDir, originUrl: verified.originUrl, untrackedPaths };
}
