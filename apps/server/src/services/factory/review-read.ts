import type { FactoryItem, ReviewVerdict } from "@agent-rishi/contracts";
import { reviewedHead } from "./approval";
import type { FactoryContext } from "./context";
import { headSeenAt } from "./rebase";
import { recheckSentFor } from "./recheck";
import { environmentStrikes, replaceBlockedReviewer, strike } from "./review-environment";

/**
 * An approval needs a reviewer that read the change (§10.1). When an agent's commands can't start
 * at all, some models approve "on the reported intent" anyway, and with green CI that would merge
 * code nobody looked at. What the session really ran decides, never what the verdict says.
 */

/**
 * Whether the reviewer read anything since the pull request got the head it was asked about: a
 * file, a search, or a command that worked. Agent Rishi's own tools say nothing of the code.
 */
function readTheChange(ctx: FactoryContext, item: FactoryItem): boolean {
  if (!item.reviewerSessionId) return false;
  const head = recheckSentFor(item) || reviewedHead(item);
  const since = head ? headSeenAt(item, head) : null;
  return ctx.repo.executionStats(item.reviewerSessionId, undefined, since).reads > 0;
}

/**
 * The answer to an approval of a change its reviewer never read, or null for any other verdict.
 * It is never recorded. The reviewer gets one more try; then the item fails as an infrastructure
 * failure and a fresh reviewer starts in a clean worktree, as for `blockers: "environment"`.
 */
export function unreadApproval(
  ctx: FactoryContext,
  item: FactoryItem,
  verdict: ReviewVerdict,
): { recorded: false; message: string } | null {
  if (verdict.verdict !== "approve" || readTheChange(ctx, item)) return null;
  const why =
    "Not recorded: your session hasn't read the change. No file read, search or command of yours worked since the pull request got this head, and an approval needs a reviewer that read the code, whatever CI says.";
  if (item.stage !== "verifying") return { recorded: false, message: why };
  if (environmentStrikes(item) > 0) {
    replaceBlockedReviewer(
      ctx,
      ctx.store.loopOrNew(item.projectId, ctx.now()),
      item,
      "approved without having read the change",
    );
    return {
      recorded: false,
      message: `${why} This was the second time, so a fresh reviewer reviews it in a clean worktree. Your review ends here: don't submit another verdict.`,
    };
  }
  strike(
    ctx,
    item,
    "The reviewer approved without having read the change: asked to read it and answer again",
  );
  return {
    recorded: false,
    message: `${why} Read the diff and the code around it, then submit a fresh verdict. If your commands can't run, submit \`request_changes\` with \`blockers: "environment"\`: a fresh reviewer takes over in a clean worktree.`,
  };
}
