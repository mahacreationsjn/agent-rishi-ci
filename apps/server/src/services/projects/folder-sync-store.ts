import {
  FOLDER_BEHIND_INBOX_MS,
  type FolderSyncStatus,
  type InboxItem,
  type Project,
  primaryFolderId,
} from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { projectCheckoutFolders, projectFolderSyncState } from "../../db/schema";
import type { InboxService } from "../inbox-service";
import { type FolderTarget, normalizeFolderTarget } from "./folder-sync-exec";
import type { FolderSyncAttemptResult } from "./folder-sync-run";

export interface FolderEntry extends FolderTarget {
  folderId: string;
  isPrimary: boolean;
  projectId: string;
}

/** Inbox item id for a folder that has stayed behind for 7 days. */
export function folderBehindInboxId(folderId: string): string {
  return `inbox:folder-behind:${folderId}`;
}

export function listFolderEntries(db: Db, project: Project): FolderEntry[] {
  const extras = db
    .select()
    .from(projectCheckoutFolders)
    .where(eq(projectCheckoutFolders.projectId, project.id))
    .all();
  const primaryTarget = normalizeFolderTarget({
    kind: "local",
    path: project.path,
    wslDistro: null,
    wslUser: null,
  });
  return [
    {
      folderId: primaryFolderId(project.id),
      isPrimary: true,
      projectId: project.id,
      ...primaryTarget,
    },
    ...extras.map((e) => ({
      folderId: e.id,
      isPrimary: false,
      projectId: project.id,
      kind: e.kind,
      path: e.path,
      wslDistro: e.wslDistro,
      wslUser: e.wslUser,
    })),
  ];
}

export function readFolderStatuses(
  db: Db,
  project: Project,
  defaultBranch: string | null,
): FolderSyncStatus[] {
  const entries = listFolderEntries(db, project);
  const rows = db
    .select()
    .from(projectFolderSyncState)
    .where(eq(projectFolderSyncState.projectId, project.id))
    .all();
  const byId = new Map(rows.map((r) => [r.folderId, r]));
  return entries.map((entry) => {
    const state = byId.get(entry.folderId);
    const headSha = state?.headSha ?? null;
    return {
      folderId: entry.folderId,
      isPrimary: entry.isPrimary,
      kind: entry.kind,
      path: entry.path,
      wslDistro: entry.wslDistro,
      wslUser: entry.wslUser,
      defaultBranch,
      headSha,
      headShortSha: headSha ? headSha.slice(0, 7) : null,
      outcome: state?.outcome ?? null,
      reason: state?.reason ?? null,
      message: state?.message ?? null,
      behindCount: state?.behindCount ?? null,
      firstBehindAt: state?.firstBehindAt ?? null,
      lastCheckedAt: state?.lastCheckedAt ?? null,
      lastUpdatedAt: state?.lastUpdatedAt ?? null,
    };
  });
}

export function settleBehindNotice(inbox: InboxService, folderId: string, note: string): void {
  const existing = inbox.find(folderBehindInboxId(folderId));
  if (existing?.status === "open") {
    inbox.settle(existing, { by: "agent-rishi", note });
  }
}

export function recordFolderSyncResult(
  db: Db,
  inbox: InboxService,
  project: Project,
  entry: FolderEntry,
  defaultBranch: string | null,
  result: FolderSyncAttemptResult,
  nowIso: string,
): void {
  const prev = db
    .select()
    .from(projectFolderSyncState)
    .where(eq(projectFolderSyncState.folderId, entry.folderId))
    .get();
  const behind = result.behindCount !== null && result.behindCount > 0;
  const caughtUp = result.outcome === "updated" || result.outcome === "already_current";

  let firstBehindAt: string | null = prev?.firstBehindAt ?? null;
  let behindNotifiedAt: string | null = prev?.behindNotifiedAt ?? null;
  if (caughtUp) {
    firstBehindAt = null;
    behindNotifiedAt = null;
    settleBehindNotice(inbox, entry.folderId, "folder is up to date");
  } else if (behind && !firstBehindAt) {
    firstBehindAt = nowIso;
  }

  if (!caughtUp && firstBehindAt && !behindNotifiedAt) {
    const elapsed = Date.parse(nowIso) - Date.parse(firstBehindAt);
    if (Number.isFinite(elapsed) && elapsed >= FOLDER_BEHIND_INBOX_MS) {
      const days = Math.max(7, Math.floor(elapsed / 86_400_000));
      const where = entry.wslDistro ? `${entry.path} (WSL ${entry.wslDistro})` : entry.path;
      const item: InboxItem = {
        id: folderBehindInboxId(entry.folderId),
        kind: "message",
        status: "open",
        priority: "normal",
        notify: "needs_you",
        title: `${project.name}: checkout folder behind for ${days} days`,
        body: `${where} has been behind ${defaultBranch ?? "the default branch"} since ${firstBehindAt.slice(0, 10)}. Last status: ${result.message}.`,
        projectId: project.id,
        sessionId: null,
        threadId: null,
        itemId: null,
        requestId: null,
        issue: null,
        pr: null,
        automationRunId: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        resolvedAt: null,
        resolution: null,
      };
      inbox.put(item);
      behindNotifiedAt = nowIso;
    }
  }

  const row = {
    folderId: entry.folderId,
    projectId: entry.projectId,
    headSha: result.headSha ?? prev?.headSha ?? null,
    outcome: result.outcome,
    reason: result.reason,
    message: result.message,
    behindCount: result.behindCount ?? prev?.behindCount ?? null,
    firstBehindAt,
    behindNotifiedAt,
    lastCheckedAt: nowIso,
    lastUpdatedAt: result.updated ? nowIso : (prev?.lastUpdatedAt ?? null),
  };
  db.insert(projectFolderSyncState)
    .values(row)
    .onConflictDoUpdate({ target: projectFolderSyncState.folderId, set: row })
    .run();
}
