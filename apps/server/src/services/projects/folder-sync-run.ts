import { isAbsolute, resolve } from "node:path";
import type { FolderSyncOutcome, FolderSyncReason } from "@agent-rishi/contracts";
import { checkPathCollisions, needsLfsUpdate, parseDiffTreeRawZ } from "./folder-sync-diff";
import {
  classifyGitError,
  createStagingRepo,
  type FolderTarget,
  joinFolderPath,
  normalizeFolderTarget,
  removeStagingRepo,
  runFolderFetchTimeout,
  runFolderGit,
} from "./folder-sync-exec";
import { checkLocalSafety, type FolderSyncCheckContext } from "./folder-sync-inspect";

export interface FolderSyncAttemptResult {
  outcome: FolderSyncOutcome;
  reason: FolderSyncReason | null;
  message: string;
  headSha: string | null;
  behindCount: number | null;
  updated: boolean;
}

const makeResult = (
  outcome: FolderSyncOutcome,
  reason: FolderSyncReason | null,
  message: string,
  headSha: string | null,
  behindCount: number | null = null,
  updated = false,
): FolderSyncAttemptResult => ({ outcome, reason, message, headSha, behindCount, updated });

/** Resolve a relative filesystem remote URL relative to `folder.path`, leaving URLs untouched. */
function resolveFetchSource(folder: FolderTarget, originUrl: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(originUrl) || /^[^/\\]+@[^:]+:/.test(originUrl)) {
    return originUrl;
  }
  if (folder.kind === "wsl") {
    return originUrl.startsWith("/") ? originUrl : joinFolderPath(folder, folder.path, originUrl);
  }
  return isAbsolute(originUrl) ? originUrl : resolve(folder.path, originUrl);
}

async function revListCount(
  ctx: FolderSyncCheckContext,
  folder: FolderTarget,
  cwd: string | undefined,
  range: string,
): Promise<number | null> {
  const res = await runFolderGit(ctx.exec, folder, ["rev-list", "--count", range], {
    ...ctx.gitOpts,
    cwd,
    readOnly: true,
  });
  if ("error" in res || res.result.code !== 0) return null;
  const n = Number(res.result.stdout.trim());
  return Number.isFinite(n) ? n : null;
}

/** Sync one checkout folder strictly by clean, hook-free fast-forward to a verified SHA. */
export async function syncCheckoutFolder(
  ctx: FolderSyncCheckContext,
  rawFolder: FolderTarget,
  defaultBranch: string,
): Promise<FolderSyncAttemptResult> {
  const folder = normalizeFolderTarget(rawFolder, ctx.gitOpts?.platform ?? process.platform);
  const initial = await checkLocalSafety(ctx, folder, defaultBranch);
  if (!initial.ok) {
    return makeResult(initial.outcome, initial.reason, initial.message, initial.headSha);
  }

  const lsRemote = await runFolderGit(
    ctx.exec,
    folder,
    ["ls-remote", "origin", `refs/heads/${defaultBranch}`],
    { ...ctx.gitOpts, readOnly: true },
  );
  if ("error" in lsRemote) {
    return makeResult("failed", lsRemote.error.reason, lsRemote.error.message, initial.headSha);
  }
  if (lsRemote.result.code !== 0) {
    const c = classifyGitError(lsRemote.result.stderr);
    return makeResult("failed", c.reason, c.message, initial.headSha);
  }
  const targetSha = lsRemote.result.stdout.trim().split(/\s+/)[0] ?? "";
  if (!/^[0-9a-f]{40,64}$/i.test(targetSha)) {
    return makeResult(
      "skipped",
      "no_default_branch",
      `Branch ${defaultBranch} not found on origin`,
      initial.headSha,
    );
  }
  if (targetSha === initial.headSha) {
    return makeResult("already_current", null, "Up to date", initial.headSha, 0);
  }

  const localObj = await runFolderGit(
    ctx.exec,
    folder,
    ["cat-file", "-e", `${targetSha}^{commit}`],
    {
      ...ctx.gitOpts,
      readOnly: true,
    },
  );
  const alreadyLocal = !("error" in localObj) && localObj.result.code === 0;
  let stagingDir: string | null = null;
  try {
    if (!alreadyLocal) {
      const objectsDir = joinFolderPath(folder, initial.commonDir, "objects");
      stagingDir = await createStagingRepo(ctx.exec, folder, objectsDir, ctx.gitOpts);
      if (!stagingDir) {
        return makeResult(
          "failed",
          "git_error",
          "Could not create staging directory",
          initial.headSha,
        );
      }
      const fetchSource = resolveFetchSource(folder, initial.originUrl);
      const fetched = await runFolderFetchTimeout(
        ctx.exec,
        folder,
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          fetchSource,
          `refs/heads/${defaultBranch}`,
        ],
        { ...ctx.gitOpts, cwd: stagingDir },
      );
      if ("error" in fetched) {
        return makeResult("failed", fetched.error.reason, fetched.error.message, initial.headSha);
      }
      if (fetched.result.code !== 0) {
        const c = classifyGitError(fetched.result.stderr);
        return makeResult("failed", c.reason, c.message, initial.headSha);
      }
      const verifyTarget = await runFolderGit(
        ctx.exec,
        folder,
        ["cat-file", "-e", `${targetSha}^{commit}`],
        {
          ...ctx.gitOpts,
          cwd: stagingDir,
          readOnly: true,
        },
      );
      if ("error" in verifyTarget || verifyTarget.result.code !== 0) {
        return makeResult(
          "skipped",
          "offline",
          "Remote branch moved during check; will retry",
          initial.headSha,
        );
      }
    }

    const inspectCwd = stagingDir ?? folder.path;
    const ancestor = await runFolderGit(
      ctx.exec,
      folder,
      ["merge-base", "--is-ancestor", initial.headSha, targetSha],
      { ...ctx.gitOpts, cwd: inspectCwd, readOnly: true },
    );
    if ("error" in ancestor) {
      return makeResult("failed", ancestor.error.reason, ancestor.error.message, initial.headSha);
    }
    if (ancestor.result.code !== 0) {
      const ahead =
        (await revListCount(ctx, folder, inspectCwd, `${targetSha}..${initial.headSha}`)) ?? 0;
      const behind = await revListCount(
        ctx,
        folder,
        inspectCwd,
        `${initial.headSha}..${targetSha}`,
      );
      const msg =
        ahead === 1
          ? "1 local commit"
          : ahead > 1
            ? `${ahead} local commits`
            : "Branch has local commits";
      return makeResult("skipped", "local_commits", msg, initial.headSha, behind);
    }

    const behindCount =
      (await revListCount(ctx, folder, inspectCwd, `${initial.headSha}..${targetSha}`)) ?? 1;
    const diffRes = await runFolderGit(
      ctx.exec,
      folder,
      ["diff-tree", "-r", "-M", "--no-commit-id", "--raw", "-z", initial.headSha, targetSha],
      { ...ctx.gitOpts, cwd: inspectCwd, readOnly: true },
    );
    if ("error" in diffRes || diffRes.result.code !== 0) {
      return makeResult(
        "failed",
        "git_error",
        "Could not inspect incoming commits",
        initial.headSha,
        behindCount,
      );
    }
    const inspection = parseDiffTreeRawZ(diffRes.result.stdout);
    if (inspection.submoduleUpdate) {
      return makeResult(
        "skipped",
        "submodule_update",
        "Update changes submodules; left alone",
        initial.headSha,
        behindCount,
      );
    }
    if (
      await needsLfsUpdate(
        ctx.exec,
        folder,
        inspectCwd,
        initial.headSha,
        targetSha,
        inspection,
        ctx.gitOpts,
      )
    ) {
      return makeResult(
        "skipped",
        "lfs_update",
        "Update uses Git LFS; left alone",
        initial.headSha,
        behindCount,
      );
    }
    const collision = await checkPathCollisions(
      ctx.exec,
      folder,
      initial.headSha,
      initial.untrackedPaths,
      inspection.addedPaths,
      ctx.gitOpts,
    );
    if (collision) {
      return makeResult(
        "skipped",
        "untracked_conflict",
        `Local file in the way (${collision})`,
        initial.headSha,
        behindCount,
      );
    }

    // Immediate pre-merge re-check (closes races between inspection and merge).
    if (ctx.beforeMergeCheck) await ctx.beforeMergeCheck();
    const recheck = await checkLocalSafety(ctx, folder, defaultBranch, initial.headSha);
    if (!recheck.ok) {
      return makeResult(
        recheck.outcome,
        recheck.reason,
        recheck.message,
        recheck.headSha ?? initial.headSha,
        behindCount,
      );
    }
    const recollision = await checkPathCollisions(
      ctx.exec,
      folder,
      initial.headSha,
      recheck.untrackedPaths,
      inspection.addedPaths,
      ctx.gitOpts,
    );
    if (recollision) {
      return makeResult(
        "skipped",
        "untracked_conflict",
        `Local file in the way (${recollision})`,
        initial.headSha,
        behindCount,
      );
    }

    // Transfer exact verified targetSha from the local staging repo (never re-fetch origin).
    if (!alreadyLocal && stagingDir) {
      const xfer = await runFolderFetchTimeout(
        ctx.exec,
        folder,
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          stagingDir,
          targetSha,
        ],
        ctx.gitOpts,
      );
      if ("error" in xfer || xfer.result.code !== 0) {
        const msg =
          "error" in xfer ? xfer.error.message : classifyGitError(xfer.result.stderr).message;
        return makeResult("failed", "git_error", msg, initial.headSha, behindCount);
      }
    }

    const mergeRes = await runFolderGit(
      ctx.exec,
      folder,
      ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", "--no-stat", targetSha],
      ctx.gitOpts,
    );
    if ("error" in mergeRes || mergeRes.result.code !== 0) {
      const stderr = "error" in mergeRes ? mergeRes.error.message : mergeRes.result.stderr;
      const lower = stderr.toLowerCase();
      if (lower.includes("untracked") || lower.includes("overwrite")) {
        return makeResult(
          "skipped",
          "untracked_conflict",
          "Local file would be overwritten",
          initial.headSha,
          behindCount,
        );
      }
      return makeResult(
        "failed",
        "git_error",
        classifyGitError(stderr).message,
        initial.headSha,
        behindCount,
      );
    }

    // Safely fast-forward existing refs/remotes/origin/<defaultBranch> if it is an ancestor.
    const remoteRef = `refs/remotes/origin/${defaultBranch}`;
    const prevRefRes = await runFolderGit(
      ctx.exec,
      folder,
      ["rev-parse", "--verify", "--quiet", remoteRef],
      {
        ...ctx.gitOpts,
        readOnly: true,
      },
    );
    const prevRefSha =
      !("error" in prevRefRes) && prevRefRes.result.code === 0
        ? prevRefRes.result.stdout.trim()
        : null;
    if (prevRefSha && prevRefSha !== targetSha) {
      const refAnc = await runFolderGit(
        ctx.exec,
        folder,
        ["merge-base", "--is-ancestor", prevRefSha, targetSha],
        {
          ...ctx.gitOpts,
          readOnly: true,
        },
      );
      if (!("error" in refAnc) && refAnc.result.code === 0) {
        await runFolderGit(
          ctx.exec,
          folder,
          ["update-ref", remoteRef, targetSha, prevRefSha],
          ctx.gitOpts,
        );
      }
    }

    return makeResult(
      "updated",
      null,
      `Fast-forwarded ${behindCount === 1 ? "1 commit" : `${behindCount} commits`}`,
      targetSha,
      0,
      true,
    );
  } finally {
    if (stagingDir) await removeStagingRepo(ctx.exec, folder, stagingDir, ctx.gitOpts);
  }
}
