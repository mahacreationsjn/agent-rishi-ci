import type { FactoryItem, FactoryLoop, Project, Session } from "@agent-rishi/contracts";
import { type ProviderCause, unavailableText, untilText } from "./availability";
import { letGoReviewer } from "./cleanup";
import type { FactoryContext } from "./context";
import {
  eligibleSwitchProviders,
  raiseSwitchInbox,
  shouldWaitForReset,
  switchCount,
  switchNote,
  switchSkipUntil,
  withSwitchMarks,
} from "./limit-switch";
import { providerWide, skipProvider } from "./provider-failure";
import { withoutRecheckRequest } from "./recheck";
import { pickReviewer } from "./reviewer-choice";

/**
 * Handle a reviewer that failed because of its provider. Usage limits obey the project's
 * `switchProviderOnLimit` / `switchProviderWaitMin`, billing safety, model profile, budget,
 * and shared 2-switch cap, preferring a provider different from the builder's when available.
 */
export async function handleReviewerProviderFailure(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
  s: Session,
  cause: ProviderCause,
): Promise<FactoryLoop> {
  if (cause.reason !== "at its usage limit") {
    if (providerWide(cause)) ctx.sessions.providerFailed(s.provider, cause);
    if (s.status === "idle") await ctx.sessions.stop(s.id);
    const name = ctx.sessions.displayName(s.provider);
    ctx.log?.(`factory: ${item.id}: reviewer on ${s.provider} failed (${cause.reason})`);
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      ...letGoReviewer(i),
      note: `The reviewer stopped: ${unavailableText(name, cause)}. A fresh reviewer starts on an available provider.`,
      nudges: skipProvider(withoutRecheckRequest(i.nudges), s.provider, cause.until, ctx.now()),
    }));
    return loop;
  }

  if (providerWide(cause)) ctx.sessions.providerFailed(s.provider, cause);
  const fromName = ctx.sessions.displayName(s.provider);
  const wait = shouldWaitForReset(loop.tuning, cause.until, ctx.now().getTime());
  if (wait !== "switch") {
    const why =
      wait === "off"
        ? "switching is off"
        : `reset is within ${loop.tuning.switchProviderWaitMin} minutes`;
    const note = `${fromName} is ${cause.reason}${untilText(cause.until)}: reviewer waits (${why})`;
    if (item.note !== note)
      ctx.store.updateItem(item.id, (i) => ({ ...i, note }), { touch: false });
    return loop;
  }

  const { eligible, reason } = await eligibleSwitchProviders(ctx, project, item, s.provider);
  if (eligible.length === 0) {
    const note = `${fromName} is ${cause.reason}${untilText(cause.until)}: reviewer waits (${reason ?? "no eligible provider"})`;
    if (item.note !== note)
      ctx.store.updateItem(item.id, (i) => ({ ...i, note }), { touch: false });
    return loop;
  }

  const builder = item.builderSessionId ? ctx.repo.find(item.builderSessionId)?.session : undefined;
  const choice = pickReviewer({
    author: {
      provider: item.builderProvider ?? builder?.provider ?? null,
      model: builder?.model ?? null,
    },
    tuning: loop.tuning,
    available: eligible,
    unavailable: [...ctx.sessions.unavailable()],
    name: (id) => ctx.sessions.displayName(id),
  });
  if (choice.wait || !eligible.includes(choice.provider)) {
    const why = choice.wait ? choice.note : (reason ?? "no eligible provider");
    const note = `${fromName} is ${cause.reason}${untilText(cause.until)}: reviewer waits (${why})`;
    if (item.note !== note)
      ctx.store.updateItem(item.id, (i) => ({ ...i, note }), { touch: false });
    return loop;
  }

  if (s.status === "idle") await ctx.sessions.stop(s.id);
  const at = ctx.now().toISOString();
  const n = switchCount(item) + 1;
  const skipUntil = switchSkipUntil(cause.until, ctx.now());
  const toName = ctx.sessions.displayName(choice.provider);
  const why = unavailableText(fromName, cause);
  ctx.log?.(`factory: ${item.id}: switching reviewer from ${s.provider} to ${choice.provider}`);
  const updated = ctx.store.updateItem(item.id, (i) => ({
    ...i,
    ...letGoReviewer(i),
    note: switchNote("reviewer", fromName, toName, why),
    nudges: withSwitchMarks(
      skipProvider(withoutRecheckRequest(i.nudges), s.provider, cause.until, ctx.now()),
      n,
      s.provider,
      skipUntil,
      at,
    ),
  }));
  raiseSwitchInbox(ctx, updated, "reviewer", s.provider, choice.provider, n, why);
  return loop;
}
