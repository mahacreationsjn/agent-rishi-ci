import type { ReviewVerdict, Session } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import type { FactoryContext } from "./context";
import * as decisions from "./decisions";
import { keepLessons } from "./lessons";
import { REVIEW_PROOF } from "./prompts-work";
import { proveVerdict } from "./review-proof";

/**
 * Settle a verdict (or throw) before this returns; its lessons are kept once GitHub shows who
 * commented on the work.
 */
export function recordReview(
  ctx: FactoryContext,
  session: Session,
  verdict: ReviewVerdict,
  /** Whether an approval has to prove each rule (`REVIEW_PROOF`). */
  proof = REVIEW_PROOF,
): Promise<Omit<decisions.ReviewOutcome, "forward">> {
  if (!proof) return settle(ctx, session, verdict);
  return proveVerdict(ctx, session, verdict).then((proved) => settle(ctx, session, proved));
}

function settle(
  ctx: FactoryContext,
  session: Session,
  verdict: ReviewVerdict,
): Promise<Omit<decisions.ReviewOutcome, "forward">> {
  const { forward, item, ...res } = decisions.submitReview(ctx, session, verdict);
  // A verdict that came after a revise round started: its findings go to the author.
  if (forward) {
    ctx.sessions
      .message(forward.sessionId, forward.text, `${item.id}:late-review:${item.attempts}`)
      .catch((error: unknown) =>
        ctx.log?.(`factory: late review to ${forward.sessionId}: ${errorMessage(error)}`),
      );
  }
  return keepLessons(ctx, item, verdict.lessons).then((kept) =>
    decisions.withKeptLessons(res, kept),
  );
}
