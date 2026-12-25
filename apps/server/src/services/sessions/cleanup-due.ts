import {
  ACTIVE_SESSION_STATUSES,
  type Session,
  type SessionStatus,
  type Settings,
} from "@agent-rishi/contracts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Sessions that may be using their worktree right now; never cleaned up. */
export const IN_USE: ReadonlySet<SessionStatus> = new Set(ACTIVE_SESSION_STATUSES);

/**
 * Whether the sweep should remove a session's worktree now: an agent session that owns a
 * worktree it is not using, and is either archived or has been inactive for `afterDays`
 * without an open pull request. Archived sessions are retried even with cleanup off.
 */
export function cleanupDue(session: Session, now: Date, settings: Settings["worktrees"]): boolean {
  if (session.role !== "agent" || !session.projectId) return false;
  if (!session.worktreePath || session.worktreeRemovedAt) return false;
  if (IN_USE.has(session.status)) return false;
  if (session.archivedAt) return true;
  if (!settings.cleanup) return false;
  if (session.pr && (session.pr.state === "open" || session.pr.state === "draft")) return false;
  return now.getTime() - Date.parse(session.updatedAt) >= settings.afterDays * DAY_MS;
}

/** The inbox item reporting that a session's worktree could not be removed. */
export function cleanupInboxId(sessionId: string): string {
  return `inbox:${sessionId}:worktree-cleanup`;
}
