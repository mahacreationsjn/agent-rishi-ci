import type { FolderSyncOutcome, FolderSyncReason } from "@agent-rishi/contracts";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Operational tables for keeping project checkout folders' default branch up to date (#167).
 * Not event-sourced (like `github_sync_state` and `runner_state`). The opt-in toggle itself
 * (`Project.keepDefaultBranchUpdated`) lives on `projects` and is event-sourced.
 */

export const projectCheckoutFolders = sqliteTable(
  "project_checkout_folders",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    kind: text("kind", { enum: ["local", "wsl"] }).notNull(),
    path: text("path").notNull(),
    wslDistro: text("wsl_distro"),
    wslUser: text("wsl_user"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("project_checkout_folders_project").on(t.projectId)],
);

export const projectFolderSyncState = sqliteTable(
  "project_folder_sync_state",
  {
    folderId: text("folder_id").primaryKey(),
    projectId: text("project_id").notNull(),
    headSha: text("head_sha"),
    outcome: text("outcome").$type<FolderSyncOutcome>(),
    reason: text("reason").$type<FolderSyncReason>(),
    message: text("message"),
    behindCount: integer("behind_count"),
    firstBehindAt: text("first_behind_at"),
    behindNotifiedAt: text("behind_notified_at"),
    lastCheckedAt: text("last_checked_at"),
    lastUpdatedAt: text("last_updated_at"),
  },
  (t) => [index("project_folder_sync_state_project").on(t.projectId)],
);
