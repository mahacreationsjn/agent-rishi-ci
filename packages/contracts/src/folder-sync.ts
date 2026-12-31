import { z } from "zod";
import { Id, Timestamp } from "./common";

/** Where an additional project checkout folder lives. */
export const ProjectCheckoutFolderKind = z.enum(["local", "wsl"]);
export type ProjectCheckoutFolderKind = z.infer<typeof ProjectCheckoutFolderKind>;

/** A user-added secondary checkout folder tracked alongside a project's own folder. */
export const ProjectCheckoutFolder = z.object({
  id: Id,
  projectId: Id,
  kind: ProjectCheckoutFolderKind,
  /** Absolute local path, or Linux-native absolute path inside WSL. */
  path: z.string().min(1),
  /** WSL distribution name when `kind` is `"wsl"`. */
  wslDistro: z.string().min(1).nullable(),
  /** Optional WSL username passed to `wsl.exe --user` when `kind` is `"wsl"`. */
  wslUser: z.string().min(1).nullable(),
  createdAt: Timestamp,
});
export type ProjectCheckoutFolder = z.infer<typeof ProjectCheckoutFolder>;

/** `POST /api/projects/:id/folder-sync/folders`: add one local or WSL checkout folder. */
export const AddCheckoutFolderRequest = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("local"),
    path: z.string().trim().min(1).max(1024),
  }),
  z.object({
    kind: z.literal("wsl"),
    path: z.string().trim().min(1).max(1024),
    wslDistro: z.string().trim().min(1).max(128),
    wslUser: z.string().trim().min(1).max(128).optional(),
  }),
]);
export type AddCheckoutFolderRequest = z.infer<typeof AddCheckoutFolderRequest>;

/** Outcome of the latest check or fast-forward attempt on a checkout folder. */
export const FolderSyncOutcome = z.enum(["updated", "already_current", "skipped", "failed"]);
export type FolderSyncOutcome = z.infer<typeof FolderSyncOutcome>;

/** Why a checkout folder was left alone or failed to sync. */
export const FolderSyncReason = z.enum([
  "in_use",
  "wrong_repository",
  "missing_folder",
  "no_origin",
  "no_default_branch",
  "detached_head",
  "not_on_default_branch",
  "uncommitted_changes",
  "untracked_conflict",
  "operation_in_progress",
  "index_lock",
  "local_commits",
  "submodule_update",
  "lfs_update",
  "offline",
  "auth_failed",
  "wsl_unavailable",
  "ownership_mismatch",
  "git_error",
]);
export type FolderSyncReason = z.infer<typeof FolderSyncReason>;

/** Sync status shown for one checkout folder (primary or user-added). */
export const FolderSyncStatus = z.object({
  /** `primary:<projectId>` for the project's main folder, or the extra folder's id. */
  folderId: z.string().min(1),
  isPrimary: z.boolean(),
  kind: ProjectCheckoutFolderKind,
  path: z.string().min(1),
  wslDistro: z.string().nullable(),
  wslUser: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  /** Full commit SHA the folder was last observed at; null if unreadable. */
  headSha: z.string().nullable(),
  /** Short commit SHA for display; null if unreadable. */
  headShortSha: z.string().nullable(),
  outcome: FolderSyncOutcome.nullable(),
  reason: FolderSyncReason.nullable(),
  /** Concise human-readable reason or result (e.g. `"3 changed files"`). */
  message: z.string().nullable(),
  /** Number of commits the folder was behind the remote default branch when checked. */
  behindCount: z.int().nonnegative().nullable(),
  /** When the folder was first observed behind in the current behind streak. */
  firstBehindAt: Timestamp.nullable(),
  lastCheckedAt: Timestamp.nullable(),
  /** When Agent Rishi last fast-forwarded this folder to a newer commit. */
  lastUpdatedAt: Timestamp.nullable(),
});
export type FolderSyncStatus = z.infer<typeof FolderSyncStatus>;

/** `GET /api/projects/:id/folder-sync` response. */
export const ProjectFolderSyncResponse = z.object({
  enabled: z.boolean(),
  defaultBranch: z.string().nullable(),
  folders: z.array(FolderSyncStatus),
});
export type ProjectFolderSyncResponse = z.infer<typeof ProjectFolderSyncResponse>;

/** `POST /api/projects/:id/folder-sync/sync`: run sync now (also when the setting is off). */
export const SyncProjectFoldersRequest = z.object({
  folderId: z.string().min(1).optional(),
});
export type SyncProjectFoldersRequest = z.infer<typeof SyncProjectFoldersRequest>;

/** `POST /api/projects/:id/folder-sync/sync` response. */
export const SyncProjectFoldersResponse = ProjectFolderSyncResponse;
export type SyncProjectFoldersResponse = z.infer<typeof SyncProjectFoldersResponse>;

/** Id used for the project's own primary checkout folder in sync state. */
export function primaryFolderId(projectId: string): string {
  return `primary:${projectId}`;
}

/** How long a folder may stay behind before one inbox notice is raised (7 days). */
export const FOLDER_BEHIND_INBOX_MS = 7 * 24 * 60 * 60 * 1000;
