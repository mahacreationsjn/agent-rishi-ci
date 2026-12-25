import type { FactoryItem, Project, Session } from "@agent-rishi/contracts";
import { conflict } from "../errors";
import { reviewedHead } from "./approval";
import { letGoReviewer } from "./cleanup";
import type { FactoryContext } from "./context";
import type { FactoryPr } from "./github-port";
import { baseBranchOf } from "./rebase";
import { CLEAN_REVIEW } from "./review-environment";

/** What a review reads: the pull request's head, in a worktree that holds exactly that. */

/**
 * Isolated PR head worktree when cleanReview/CLEAN_REVIEW/replacement applies; null to share the
 * builder's worktree, and then only when it holds exactly the PR's head.
 */
export async function reviewHead(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
  pr: FactoryPr,
  cleanReview = true,
): Promise<{ headSha: string; baseBranch: string } | null | undefined> {
  if ((cleanReview || item.nudges[CLEAN_REVIEW] || item.reviewerSessionId) && pr.headSha) {
    return { headSha: pr.headSha, baseBranch: baseBranchOf(project) };
  }
  const builder = item.builderSessionId ? ctx.repo.find(item.builderSessionId)?.session : undefined;
  if (builder?.worktreePath && !builder.worktreeRemovedAt) {
    const at = await ctx.worktreeAt(builder).catch(() => null);
    if (at?.head && at.head === pr.headSha && at.changed.length === 0) return null;
  }
  return pr.headSha ? { headSha: pr.headSha, baseBranch: baseBranchOf(project) } : undefined;
}

/**
 * A review in the builder's own worktree (`cleanReview` off) read what was there: refused when that
 * isn't the pull request's head any more, and a fresh reviewer starts in a worktree of its own.
 * Null when the reviewer had one already: there is nothing to look up.
 */
export function assertReviewedHead(ctx: FactoryContext, session: Session): Promise<void> | null {
  const item = session.projectId
    ? ctx.store.items(session.projectId).find((i) => i.reviewerSessionId === session.id)
    : undefined;
  const builder = item?.builderSessionId
    ? ctx.repo.find(item.builderSessionId)?.session
    : undefined;
  if (item?.stage !== "verifying" || !builder?.worktreePath) return null;
  if (session.cwd !== builder.worktreePath) return null;
  return assertStillAt(ctx, item, builder);
}

export async function assertStillAt(
  ctx: FactoryContext,
  item: FactoryItem,
  builder: Session,
): Promise<void> {
  const at = await ctx.worktreeAt(builder);
  if (at.head === reviewedHead(item) && at.changed.length === 0) return;
  const now = ctx.now().toISOString();
  ctx.store.updateItem(item.id, (i) => ({
    ...i,
    ...letGoReviewer(i),
    nudges: { ...i.nudges, [CLEAN_REVIEW]: now },
  }));
  throw conflict(
    "Not recorded: the worktree you reviewed isn't at the pull request's head any more. End your turn; a fresh review starts on the head itself.",
    "stale_review_head",
  );
}
