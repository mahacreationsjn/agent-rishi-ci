import type { BudgetTarget, Session, WorkspaceRequest } from "@agent-rishi/contracts";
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

/** Recover the checkout of a factory reviewer if its workspace was removed. */
export function pinnedReviewWorkspace(
  session: Session,
): Pick<WorkspaceRequest, "detachedCommit" | "baseRef" | "fetch"> {
  if (
    session.branch === null &&
    session.workKey.startsWith("factory:review:") &&
    session.baseBranch &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(session.baseBranch)
  ) {
    return { detachedCommit: session.baseBranch, baseRef: session.baseBranch, fetch: true };
  }
  return {};
}
