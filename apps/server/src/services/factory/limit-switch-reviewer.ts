import type { FactoryItem, FactoryLoop, Project, Session } from "@agent-rishi/contracts";
import { type ProviderCause, unavailableText, untilText } from "./availability";
import { letGoReviewer } from "./cleanup";
import type { FactoryContext } from "./context";
import {
  eligibleSwitchTargets,
  raiseSwitchInbox,
  shouldWaitForReset,
  switchCount,
  switchNote,
  switchSkipUntil,
  verifySwitchTarget,
  withSwitchMarks,
} from "./limit-switch";
import { providerWide, skipProvider, skippedProviders } from "./provider-failure";
import { withoutRecheckRequest } from "./recheck";
import { pickReviewer, type ReviewerChoice, type ReviewerWait } from "./reviewer-choice";

/**
 * Re-check a pending free-model reviewer switch target right before launching; fall back to the
 * next eligible target (never another model on the invalidated provider) or wait if none exists.
 */
export async function resolvePendingReviewerChoice(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
): Promise<ReviewerChoice | ReviewerWait> {
  const pinned = item.pendingReviewerSwitch;
  if (!pinned) {
    return { wait: true, note: "Waiting: no reviewer switch target" };
  }
  const check = await verifySwitchTarget(ctx, project, pinned.fromProvider, {
    provider: pinned.provider,
    model: pinned.model,
    free: pinned.free,
  });
  const builder = item.builderSessionId ? ctx.repo.find(item.builderSessionId)?.session : undefined;
  const author = {
    provider: item.builderProvider ?? builder?.provider ?? null,
    model: builder?.model ?? null,
  };
  if (check.ok) {
    return {
      wait: false,
      provider: pinned.provider,
      model: pinned.model,
      crossProvider: pinned.provider !== author.provider,
      note: null,
    };
  }
  // Keep `pendingReviewerSwitch` while waiting so the next tick does not fall through to
  // `chooseReviewer` and start the invalidated provider on a different model.
  const skipped = skippedProviders(item, ctx.now()).map((s) => s.provider);
  const { eligible, reason } = await eligibleSwitchTargets(
    ctx,
    project,
    item,
    pinned.fromProvider,
    {
      excludeProviders: [pinned.provider, ...skipped],
      ignoreCap: true,
    },
  );
  if (eligible.length === 0) {
    return {
      wait: true,
      note: `Waiting: ${check.reason}${reason ? ` (${reason})` : ""}`,
    };
  }
  const choice = pickReviewer({
    author,
    tuning: loop.tuning,
    available: eligible.map((t) => t.provider),
    unavailable: [...ctx.sessions.unavailable()],
    name: (id) => ctx.sessions.displayName(id),
  });
  if (choice.wait) {
    return { wait: true, note: `Waiting: ${check.reason}; ${choice.note}` };
  }
  const fallback = eligible.find((t) => t.provider === choice.provider);
  if (!fallback) {
    return { wait: true, note: `Waiting: ${check.reason}` };
  }
  const fallbackNote = `${check.reason}; the review ran on ${ctx.sessions.displayName(fallback.provider)}${fallback.free && fallback.model ? ` (${fallback.model}, free)` : ""}.`;
  return fallback.free
    ? {
        wait: false,
        provider: fallback.provider,
        model: fallback.model,
        crossProvider: choice.crossProvider,
        note: choice.note ?? fallbackNote,
      }
    : { ...choice, note: choice.note ?? fallbackNote };
}

/**
 * Handle a reviewer that failed because of its provider. Usage limits obey the project's
 * `switchProviderOnLimit` / `switchProviderWaitMin`, billing safety, free-model pinning for
 * unknown-billing providers, model profile, budget, and shared 2-switch cap, preferring a
 * provider different from the builder's when available.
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
      pendingReviewerSwitch: null,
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

  const { eligible, reason } = await eligibleSwitchTargets(ctx, project, item, s.provider);
  if (eligible.length === 0) {
    const note = `${fromName} is ${cause.reason}${untilText(cause.until)}: reviewer waits (${reason ?? "no eligible provider"})`;
    if (item.note !== note)
      ctx.store.updateItem(item.id, (i) => ({ ...i, note }), { touch: false });
    return loop;
  }

  const eligibleIds = eligible.map((t) => t.provider);
  const builder = item.builderSessionId ? ctx.repo.find(item.builderSessionId)?.session : undefined;
  const choice = pickReviewer({
    author: {
      provider: item.builderProvider ?? builder?.provider ?? null,
      model: builder?.model ?? null,
    },
    tuning: loop.tuning,
    available: eligibleIds,
    unavailable: [...ctx.sessions.unavailable()],
    name: (id) => ctx.sessions.displayName(id),
  });
  const target = choice.wait ? undefined : eligible.find((t) => t.provider === choice.provider);
  if (choice.wait || !target) {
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
  const toName = ctx.sessions.displayName(target.provider);
  const why = unavailableText(fromName, cause);
  ctx.log?.(
    `factory: ${item.id}: switching reviewer from ${s.provider} to ${target.provider}${target.free && target.model ? ` (${target.model}, free)` : ""}`,
  );
  const updated = ctx.store.updateItem(item.id, (i) => ({
    ...i,
    ...letGoReviewer(i),
    pendingReviewerSwitch: target.free
      ? { fromProvider: s.provider, provider: target.provider, model: target.model, free: true }
      : null,
    note: switchNote("reviewer", fromName, toName, why, target),
    nudges: withSwitchMarks(
      skipProvider(withoutRecheckRequest(i.nudges), s.provider, cause.until, ctx.now()),
      n,
      s.provider,
      skipUntil,
      at,
    ),
  }));
  raiseSwitchInbox(ctx, updated, "reviewer", s.provider, target.provider, n, why, target);
  return loop;
}
