import {
  type FactoryItem,
  type FactoryLoop,
  type FactoryPendingSwitch,
  type FactoryQueuedSwitchMessage,
  isActiveSession,
  type Project,
  type QueuedMessage,
  type Session,
} from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { type Unavailable, unavailableText } from "./availability";
import type { FactoryContext } from "./context";
import { buildTakeoverBrief } from "./limit-switch-brief";
import {
  eligibleSwitchTargets,
  raiseSwitchInbox,
  shouldWaitForReset,
  switchCount,
  switchNote,
  switchSkipUntil,
  verifySwitchTarget,
  withSwitchMarks,
} from "./limit-switch-rules";
import { FACTORY_STARTER } from "./starter";

export {
  billingAllowed,
  eligibleSwitchProviders,
  eligibleSwitchTargets,
  MAX_LIMIT_SWITCHES,
  raiseSwitchInbox,
  resolveSwitchTargetModel,
  SWITCH_PREFIX,
  SWITCH_SKIP_PREFIX,
  type SwitchTarget,
  shouldWaitForReset,
  skippedBySwitch,
  switchCount,
  switchInboxId,
  switchNote,
  switchSkipUntil,
  verifySwitchTarget,
  withSwitchMarks,
} from "./limit-switch-rules";

function drainFactoryQueued(taken: readonly QueuedMessage[]): FactoryQueuedSwitchMessage[] {
  return taken
    .filter((m) => m.from === "factory")
    .map((m) => ({
      text: m.input.text,
      ...(m.input.factoryIntent ? { intent: m.input.factoryIntent } : {}),
    }));
}

/** Finalize ownership transfer after the new session exists in `repo`. */
function completePendingSwitch(
  ctx: FactoryContext,
  item: FactoryItem,
  pending: FactoryPendingSwitch,
  newSession: Session,
  skipUntil?: string,
): FactoryItem {
  // Clear old.worktreePath only AFTER the new session row exists with worktreePath set.
  if (ctx.repo.find(pending.fromSessionId)?.session.worktreePath) {
    ctx.repo.update(pending.fromSessionId, (s) =>
      s.worktreePath === null ? s : { ...s, worktreePath: null },
    );
  }
  const at = ctx.now().toISOString();
  const fromName = ctx.sessions.displayName(pending.fromProvider);
  const toName = ctx.sessions.displayName(newSession.provider);
  const until = skipUntil ?? switchSkipUntil(null, ctx.now());
  const target = { model: pending.toModel, free: pending.toModelFree };
  const updated = ctx.store.updateItem(item.id, (i) => ({
    ...i,
    builderSessionId: newSession.id,
    builderProvider: newSession.provider,
    earlierSessionIds: [...new Set([...i.earlierSessionIds, pending.fromSessionId])],
    pendingSwitch: null,
    note: switchNote("builder", fromName, toName, pending.reason, target),
    nudges: withSwitchMarks(i.nudges, pending.switchNumber, pending.fromProvider, until, at),
  }));
  raiseSwitchInbox(
    ctx,
    updated,
    "builder",
    pending.fromProvider,
    newSession.provider,
    pending.switchNumber,
    pending.reason,
    target,
  );
  return updated;
}

/**
 * Re-check `pending`'s target right before launching, fall back to the next eligible provider
 * when the target is gone or no longer free, and keep `pendingSwitch` waiting (rather than
 * failing the stopped old builder) when no eligible target remains.
 */
async function launchAndComplete(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
  old: Session,
  pending: FactoryPendingSwitch,
  skipUntil?: string,
): Promise<{ switched: boolean; reason: string | null }> {
  let active = pending;
  const check = await verifySwitchTarget(ctx, project, pending.fromProvider, {
    provider: pending.toProvider,
    model: pending.toModel,
    free: pending.toModelFree,
  });
  if (!check.ok) {
    const { eligible, reason } = await eligibleSwitchTargets(
      ctx,
      project,
      item,
      pending.fromProvider,
      {
        wantedAuto: loop.tuning.builderProvider === "auto",
        excludeProviders: [pending.toProvider],
      },
    );
    const fallback = eligible[0];
    if (!fallback) {
      const waitNote = `Waiting after ${pending.reason}: ${check.reason}${reason ? `; ${reason}` : ""}`;
      if (item.note !== waitNote) {
        ctx.store.updateItem(item.id, (i) => ({ ...i, note: waitNote }), { touch: false });
      }
      return { switched: false, reason: check.reason };
    }
    active = {
      ...pending,
      toProvider: fallback.provider,
      toModel: fallback.model,
      toModelFree: fallback.free,
    };
    ctx.store.updateItem(item.id, (i) => ({ ...i, pendingSwitch: active }));
  }

  const fromName = ctx.sessions.displayName(active.fromProvider);
  const toName = ctx.sessions.displayName(active.toProvider);
  const brief = buildTakeoverBrief({
    item,
    source: old,
    fromName,
    toName,
    reason: active.reason,
    queued: active.queued,
    model: active.toModel,
    free: active.toModelFree,
  });
  let createdSession: Session | undefined;
  try {
    const res = ctx.sessions.sessionService.followups.factoryTakeover(
      old.id,
      {
        provider: active.toProvider,
        model: active.toModel,
        brief,
        by: { parentSessionId: null, startedBy: FACTORY_STARTER },
        pr: item.pr ?? old.pr,
      },
      (session) => {
        createdSession = session;
        ctx.store.updateItem(item.id, (i) =>
          i.pendingSwitch
            ? { ...i, pendingSwitch: { ...i.pendingSwitch, newSessionId: session.id } }
            : i,
        );
      },
    );
    const adopted = createdSession ?? ctx.repo.find(res.sessionId)?.session;
    if (!adopted) {
      throw new Error("Replacement session was not recorded");
    }
    completePendingSwitch(ctx, ctx.store.item(item.id) ?? item, active, adopted, skipUntil);
    return { switched: true, reason: null };
  } catch (error) {
    if (createdSession) {
      completePendingSwitch(
        ctx,
        ctx.store.item(item.id) ?? item,
        active,
        createdSession,
        skipUntil,
      );
      return { switched: true, reason: null };
    }
    ctx.log?.(`factory: ${item.id}: builder switch failed: ${errorMessage(error)}`);
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      pendingSwitch: null,
      note: `${fromName} hit its usage limit; could not switch to ${toName} (${errorMessage(error)})`,
    }));
    return { switched: false, reason: errorMessage(error) };
  }
}

/**
 * Attempt to switch an item's builder to another eligible provider at a usage limit.
 * Returns `{ switched: true }` once ownership transferred, or `{ switched: false, reason }`
 * when the builder should wait instead (`reason` is null when the setting is off or reset is near).
 */
export async function maybeSwitchBuilderOnLimit(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
  s: Session,
  limit: Unavailable,
): Promise<{ switched: boolean; reason: string | null }> {
  const decision = shouldWaitForReset(loop.tuning, limit.until, ctx.now().getTime());
  if (decision !== "switch") return { switched: false, reason: null };
  const canTakeOver = ctx.sessions.sessionService.followups?.canTakeOverWorktree(s.id) ?? false;
  if (!canTakeOver || !s.worktreePath) {
    return { switched: false, reason: "no local worktree to take over" };
  }
  const { eligible, reason } = await eligibleSwitchTargets(ctx, project, item, s.provider, {
    wantedAuto: loop.tuning.builderProvider === "auto",
  });
  const target = eligible[0];
  if (!target) return { switched: false, reason };

  const fromName = ctx.sessions.displayName(s.provider);
  const switchNumber = switchCount(item) + 1;
  const why = unavailableText(fromName, limit);
  const skipUntil = switchSkipUntil(limit.until, ctx.now());
  const pending: FactoryPendingSwitch = {
    fromSessionId: s.id,
    fromProvider: s.provider,
    toProvider: target.provider,
    toModel: target.model,
    toModelFree: target.free,
    worktreePath: s.worktreePath,
    branch: s.branch,
    baseBranch: s.baseBranch,
    switchNumber,
    reason: why,
    startedAt: ctx.now().toISOString(),
    newSessionId: null,
    queued: [],
  };
  ctx.store.updateItem(item.id, (i) => ({ ...i, pendingSwitch: pending }));

  let taken: QueuedMessage[];
  try {
    taken = await ctx.sessions.sessionService.stopKeepingQueue(s.id);
  } catch (error) {
    ctx.log?.(`factory: ${item.id}: stopping ${s.id} before switch failed: ${errorMessage(error)}`);
    ctx.store.updateItem(item.id, (i) => ({ ...i, pendingSwitch: null }));
    return { switched: false, reason: "could not stop the old builder session" };
  }
  const afterStop = ctx.repo.find(s.id)?.session;
  if (!afterStop || isActiveSession(afterStop)) {
    ctx.store.updateItem(item.id, (i) => ({ ...i, pendingSwitch: null }));
    return { switched: false, reason: "old builder session is still stopping" };
  }
  const queued = drainFactoryQueued(taken);
  const withQueue: FactoryPendingSwitch = { ...pending, queued };
  ctx.store.updateItem(item.id, (i) => ({ ...i, pendingSwitch: withQueue }));
  return launchAndComplete(
    ctx,
    project,
    loop,
    ctx.store.item(item.id) ?? item,
    afterStop,
    withQueue,
    skipUntil,
  );
}

/**
 * Recover an in-progress builder switch recorded on `item.pendingSwitch` after a restart.
 * Returns `loop` when recovery handled this tick, or null when no switch is pending.
 */
export async function recoverPendingSwitch(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
): Promise<FactoryLoop | null> {
  const pending = item.pendingSwitch;
  if (!pending) return null;
  if (pending.newSessionId) {
    const adopted = ctx.repo.find(pending.newSessionId)?.session;
    if (adopted) {
      const old = ctx.repo.find(pending.fromSessionId)?.session;
      if (old && isActiveSession(old)) {
        await ctx.sessions.sessionService.stopKeepingQueue(old.id).catch(() => undefined);
      }
      completePendingSwitch(ctx, item, pending, adopted);
      return loop;
    }
  }
  const old = ctx.repo.find(pending.fromSessionId)?.session;
  if (!old || isActiveSession(old)) {
    ctx.store.updateItem(item.id, (i) => ({ ...i, pendingSwitch: null }));
    return null;
  }
  await launchAndComplete(ctx, project, loop, item, old, pending);
  return loop;
}
