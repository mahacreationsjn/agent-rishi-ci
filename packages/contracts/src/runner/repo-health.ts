import { z } from "zod";

/**
 * Repository health check and repair contracts (`git.checkHealth`).
 * Used after an unclean stop to inspect `refs/agent-rishi/`, user refs/objects/index,
 * and registered worktrees. Only damaged loose refs under `refs/agent-rishi/` are ever
 * moved aside (into Agent Rishi's data folder, never deleted); user state is strictly read-only.
 */

/** Why a ref or object failed the health check. */
export const RepoRefDamageReason = z.enum(["empty", "bad_content", "missing_object"]);
export type RepoRefDamageReason = z.infer<typeof RepoRefDamageReason>;

/** A damaged ref under `refs/agent-rishi/` (Agent Rishi's own checkpoint/internal namespace). */
export const DamagedOwnRef = z.object({
  /** Full ref name, e.g. `refs/agent-rishi/checkpoints/<session>/<index>`. */
  ref: z.string(),
  reason: RepoRefDamageReason,
  detail: z.string(),
  /** Quarantine path inside Agent Rishi's data directory where the file was moved; null if read-only or packed. */
  movedTo: z.string().nullable(),
});
export type DamagedOwnRef = z.infer<typeof DamagedOwnRef>;

/** Kind of user-owned git item found damaged during a read-only check. */
export const DamagedUserItemKind = z.enum([
  "branch",
  "tag",
  "remote_ref",
  "head",
  "index",
  "object",
  "packed_ref",
]);
export type DamagedUserItemKind = z.infer<typeof DamagedUserItemKind>;

/** A damaged user-owned item reported without modifying it. */
export const DamagedUserItem = z.object({
  kind: DamagedUserItemKind,
  /** Ref name or file name (e.g. `refs/heads/main`, `.git/index`). */
  name: z.string(),
  reason: RepoRefDamageReason,
  detail: z.string(),
  /** Read-only git command the user can run to inspect the damage. */
  inspectCommand: z.string(),
});
export type DamagedUserItem = z.infer<typeof DamagedUserItem>;

/** A worktree whose own git metadata files are empty (0 bytes). */
export const DamagedWorktree = z.object({
  path: z.string(),
  emptyFiles: z.array(z.string()),
  managed: z.boolean(),
});
export type DamagedWorktree = z.infer<typeof DamagedWorktree>;

/** Outcome of retrying `git fetch` after repairing damaged `refs/agent-rishi/` refs. */
export const RepoFetchAfterRepair = z.enum(["not_run", "ok", "offline", "damaged", "no_origin"]);
export type RepoFetchAfterRepair = z.infer<typeof RepoFetchAfterRepair>;

/** Outcome of fetching `origin` during `workspace.prepare`. */
export const WorkspaceFetchStatus = z.enum(["ok", "offline", "skipped"]);
export type WorkspaceFetchStatus = z.infer<typeof WorkspaceFetchStatus>;

/** Extra fetch metadata returned on `workspace.prepare` results. */
export const WorkspacePrepareFetchFields = {
  /** Outcome of `fetch` when preparing a worktree (`offline` kept the local base). */
  fetchStatus: WorkspaceFetchStatus.optional(),
  /** Human-readable note when `fetchStatus` is `offline`. */
  fetchNote: z.string().optional(),
};

/** Summary returned by `git.checkHealth`. */
export const RepoHealthReport = z.object({
  repoPath: z.string(),
  /** True when nothing damaged was found (and fetch did not fail as damaged). */
  ok: z.boolean(),
  checkedRefs: z.int().nonnegative(),
  checkedWorktrees: z.int().nonnegative(),
  damagedOwnRefs: z.array(DamagedOwnRef),
  damagedUserItems: z.array(DamagedUserItem),
  damagedWorktrees: z.array(DamagedWorktree),
  fetchAfterRepair: RepoFetchAfterRepair,
  fetchError: z.string().nullable(),
  durationMs: z.number().nonnegative(),
});
export type RepoHealthReport = z.infer<typeof RepoHealthReport>;

/** Commands added to `RunnerCommand` for repository health checking. */
export const RepoHealthCommands = [
  /**
   * Check a repository for empty or dangling refs (both `refs/agent-rishi/` and user refs),
   * empty index/HEAD, and worktrees with empty admin files. When `repair` is true, moves only
   * damaged loose refs under `refs/agent-rishi/` into `quarantineDir` (never deleted).
   */
  z.object({
    name: z.literal("git.checkHealth"),
    repoPath: z.string().min(1),
    repair: z.boolean().optional(),
    /** Folder inside Agent Rishi's data dir where damaged `refs/agent-rishi/` files are moved. */
    quarantineDir: z.string().min(1).optional(),
    /** Retry `git fetch origin` when at least one `refs/agent-rishi/` ref was moved aside. */
    fetchAfterRepair: z.boolean().optional(),
    /** Extra worktree paths to inspect for empty metadata files. */
    worktreePaths: z.array(z.string()).optional(),
  }),
] as const;

/** Result schemas matching `RepoHealthCommands`. */
export const RepoHealthCommandResults = {
  "git.checkHealth": RepoHealthReport,
};
