import type { ErrorInfo, FactoryItem, FactoryLoop, Project, Session } from "@agent-rishi/contracts";
import { awaitsRetryDecision } from "../../events/reducer/retry";
import type { SessionRepo } from "../sessions/repo";
import { turnLine } from "../sessions/turn-line";
import { untilText } from "./availability";
import type { FactoryContext } from "./context";
import { maybeSwitchBuilderOnLimit } from "./limit-switch";
import { providerFailure } from "./provider-failure";

/**
 * Sessions that carry on by themselves (§7.3, `AutoRetry`): the last turn failed for a reason
 * that passes (a usage limit, an overloaded provider), and the session is idle until its
 * automatic retry. It hasn't stopped: any message, such as a reminder of its pull request,
 * cancels that retry, meets the same limit and uses up the attempts. When the retries run out,
 * or are switched off, the session fails, and the factory acts on that.
 */
export function awaitedRetry(
  repo: Pick<SessionRepo, "rootTurnIds" | "turn">,
  s: Session,
): { error: ErrorInfo; failedAt: string } | null {
  if (s.status !== "idle") return null;
  const last = turnLine(repo, s).at(-1);
  const turn = last ? repo.turn(s.id, last) : undefined;
  if (turn?.status !== "failed" || !turn.error || turn.kind === "compact") return null;
  if (!awaitsRetryDecision(s, turn.error)) return null;
  return { error: turn.error, failedAt: turn.completedAt ?? turn.startedAt };
}

/**
 * True while the item's builder waits for its automatic retry: the item says so, and at a usage
 * limit new work goes to other providers until the reset.
 */
export function builderAwaitsRetry(ctx: FactoryContext, item: FactoryItem, s: Session): boolean {
  const waits = awaitedRetry(ctx.repo, s);
  if (!waits) return false;
  const limit = waits.error.kind === "usage_limit" ? providerFailure(ctx.repo, ctx.inbox, s) : null;
  if (limit) ctx.sessions.providerFailed(s.provider, limit, waits.failedAt);
  const name = ctx.sessions.displayName(s.provider);
  const note = limit
    ? `${name} is ${limit.reason}${untilText(limit.until)}: the builder carries on by itself after that`
    : `${name} failed for a reason that passes: the builder tries again by itself`;
  if (item.note !== note) {
    ctx.store.updateItem(item.id, (i) => ({ ...i, note }), { touch: false });
  }
  return true;
}

/**
 * Check whether the builder waits for its automatic retry or switches to another eligible
 * provider when a usage limit reset is further away than `switchProviderWaitMin`.
 */
export async function builderAwaitsRetryOrSwitch(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
  s: Session,
): Promise<boolean> {
  const waits = awaitedRetry(ctx.repo, s);
  if (!waits) return false;
  const limit = waits.error.kind === "usage_limit" ? providerFailure(ctx.repo, ctx.inbox, s) : null;
  if (limit) {
    ctx.sessions.providerFailed(s.provider, limit, waits.failedAt);
    const outcome = await maybeSwitchBuilderOnLimit(ctx, project, loop, item, s, limit);
    if (outcome.switched) return true;
    const name = ctx.sessions.displayName(s.provider);
    const why = outcome.reason ? ` (${outcome.reason})` : "";
    const note = `${name} is ${limit.reason}${untilText(limit.until)}: the builder carries on by itself after that${why}`;
    const current = ctx.store.item(item.id) ?? item;
    if (current.note !== note) {
      ctx.store.updateItem(item.id, (i) => ({ ...i, note }), { touch: false });
    }
    return true;
  }
  return builderAwaitsRetry(ctx, item, s);
}
