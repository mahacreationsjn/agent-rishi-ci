import {
  ACTIVE_SESSION_STATUSES,
  type Session,
  type SessionStatus,
  type Settings,
} from "@agent-rishi/contracts";
import { isTeamCheckout } from "./launcher-helpers";
import type { SessionRepo } from "./repo";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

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

type Turns = Pick<SessionRepo, "rootTurnIds">;

/**
 * Whether a session is a team role's checkout of its run's commit that nobody has written to
 * since. Once the owner has, what is in it may be their work, and it goes as any worktree does.
 */
export const holdsNoWork = (session: Session, turns: Turns): boolean =>
  isTeamCheckout(session) && turns.rootTurnIds(session).length <= 1;

/** Whether the sweep should remove a role's checkout whose removal failed or was cut off. */
export function roleLeftover(session: Session, now: Date, turns: Turns): boolean {
  if (session.worktreeRemovedAt || IN_USE.has(session.status)) return false;
  return now.getTime() - Date.parse(session.updatedAt) >= HOUR_MS && holdsNoWork(session, turns);
}

/** The inbox item reporting that a session's worktree could not be removed. */
export function cleanupInboxId(sessionId: string): string {
  return `inbox:${sessionId}:worktree-cleanup`;
}
