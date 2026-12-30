import {
  type BudgetTarget,
  type Session,
  type StartWorkspaceRequest,
  type TeamSession,
  teamStepWorkKey,
  type WorkspaceRequest,
} from "@agent-rishi/contracts";
import type { PreparedWorkspace } from "./clone-workspace";

export interface SpendReservationPort {
  reserveSpend: (key: string, target: BudgetTarget) => number;
  releaseSpend: (key: string) => void;
}

export function plainWorkspace(cwd: string): PreparedWorkspace {
  return {
    cwd,
    worktreePath: null,
    branch: null,
    baseBranch: null,
    fallback: null,
    setupNote: null,
  };
}

export function defaultWorkspaceMeta(workspace: WorkspaceRequest) {
  return { workspaceMode: workspace.mode, workspaceFallback: null, forced: null, queuedBehind: [] };
}

/**
 * Where a team's role works: in a checkout of its run's commit, without a branch; else on a branch
 * of its own when it writes code, or in the project folder.
 */
export function roleWorkspace(team: TeamSession, commit?: string): StartWorkspaceRequest {
  if (commit) return { mode: "worktree", detachedCommit: commit, baseRef: commit };
  return { mode: team.permissions?.rights.includes("write-code") ? "worktree" : "repo_root" };
}

/** The commit a session works in a checkout of, without a branch; null for any other session. */
function pinnedCommit({ branch, baseBranch }: Session): string | null {
  const pinned = branch === null && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseBranch ?? "");
  return pinned ? baseBranch : null;
}

/** Whether a session is a team role in a checkout of its run's commit. */
export const isTeamCheckout = (session: Session): boolean =>
  session.workKey === teamStepWorkKey(session.id) &&
  session.worktreePath !== null &&
  pinnedCommit(session) !== null;

/** Recover the checkout of a factory reviewer or a team's role if its workspace was removed. */
export function pinnedWorkspace(
  session: Session,
): Pick<WorkspaceRequest, "detachedCommit" | "baseRef" | "fetch"> {
  const commit = pinnedCommit(session);
  if (!commit) return {};
  const pin = { detachedCommit: commit, baseRef: commit };
  if (session.workKey.startsWith("factory:review:")) return { ...pin, fetch: true };
  return session.workKey === teamStepWorkKey(session.id) ? pin : {};
}
