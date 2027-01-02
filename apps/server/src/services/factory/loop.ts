import {
  type FactoryItem,
  type FactoryLoop,
  type FactoryLoopState,
  isFactoryMode,
  type Project,
} from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { reviseAfterReverts } from "./after-revert";
import { assignAgents } from "./assign";
import { archiveFinished, sweepFailedSessions } from "./cleanup";
import { settleClosedIssues } from "./closed-issues";
import { budgetSpend, type FactoryContext } from "./context";
import { restingState, stoppedLoop } from "./controls";
import { advanceDrain } from "./drain";
import { fileDueFollowUps } from "./follow-ups";
import { pruneHeldFollowups } from "./held-followups";
import { settleHolds } from "./hold";
import { classifyPending, intakeFailedChecks, intakeIssues } from "./intake";
import { settleIssueChanges } from "./issue-text";
import { enforceItemBudgets } from "./item-budget";
import { settleLateStarts } from "./late-start";
import { advanceOwned } from "./owned";
import { budgetExceeded, localDay } from "./policy";
import { advanceBuilding, advanceWatching, inMergeOrder } from "./progress";
import { advanceQueue } from "./queue-pass";
import { closeReplacedPrs } from "./rebuild";
import { recoverInfraFailures } from "./recover";
import { resumeWhenGreen } from "./revert";
import { startQueuedReverts } from "./revert-start";
import { advanceScout } from "./scout";
import { settleSpecInbox } from "./spec-approval";
import { closeEarlyPrs } from "./spec-early-pr";
import { settleSpotCheckInbox } from "./spot-checks";
import { settleMovedRepo, settleTrust } from "./standing";
import { assertRunning, FactoryStopped, isStopped } from "./stopped";
import { OWNED_STAGES } from "./store";
import { recoverTurnRaceFailures } from "./turn-race";
import { advanceVerifying } from "./verify";

export { FACTORY_LABEL } from "./intake";

/** What a tick needs besides the context: the daily digest hook. */
export interface TickHooks {
  /** Write the digest for `day` (called once when the day rolls over). */
  digest(project: Project, loop: FactoryLoop, day: string): Promise<unknown>;
}

/**
 * One step of a project's factory loop (§10.1). The server drives the state machine and
 * enforces the limits; agents only do the judgement. Safe to call at any time and after a
 * restart: every step reads the persisted state and moves it forward.
 *
 * Order: work in flight moves first (watch, build, verify), finished work's sessions are
 * archived, then intake (new issues, failed checks on main), Identify type, the free agents
 * take the queue, and last the dark factory's scout gets whatever agents are still free. Who
 * gets a free agent is decided by `slots.ts` (reviews, then fixes and rebases, then builds,
 * then the scout), whatever the order the steps run in. Issues held out of the loop (`hold.ts`)
 * are neither taken in nor started; work already under way carries on.
 */
export async function runTick(
  ctx: FactoryContext,
  projectId: string,
  hooks: TickHooks,
): Promise<FactoryLoop> {
  try {
    return await tick(ctx, projectId, hooks);
  } catch (error) {
    if (!(error instanceof FactoryStopped)) throw error;
    // A kill switch went on meanwhile: whatever the tick had in hand, the loop is stopped.
    const now = ctx.now();
    return save(ctx, stoppedLoop(ctx.store.loopOrNew(projectId, now)), now);
  }
}

async function tick(
  ctx: FactoryContext,
  projectId: string,
  hooks: TickHooks,
): Promise<FactoryLoop> {
  const project = ctx.projects.get(projectId);
  const now = ctx.now();
  let loop = ctx.store.loopOrNew(projectId, now);
  if (!isFactoryMode(project.autonomyMode) || project.archivedAt) {
    if (loop.state !== "idle" && loop.state !== "stopped") loop = { ...loop, state: "idle" };
    return save(ctx, { ...loop, drain: null }, now);
  }
  if (isStopped(ctx, projectId)) {
    await ctx.sessions.stopRest(projectId);
    return save(ctx, { ...loop, state: "stopped", drain: null }, now);
  }
  if (loop.state === "stopped") loop = { ...loop, state: restingState(loop) };

  // Day rollover: digest for the day that ended, fresh counters; a budget pause ends.
  const today = localDay(now);
  if (loop.day !== today) {
    if (loop.lastDigestDay !== loop.day) {
      await hooks.digest(project, loop, loop.day);
      loop = { ...loop, lastDigestDay: loop.day };
    }
    loop = { ...loop, day: today, mergesToday: 0 };
    if (loop.state === "paused" && loop.pausedReason?.startsWith("daily")) {
      loop = { ...loop, state: "idle", pausedReason: null };
    }
  }

  // Who is installed and signed in: detected again in the background every few minutes.
  ctx.sessions.refreshAvailability();
  // Work that waited for an agent on the last tick gets the free slots first (`slots.ts`).
  ctx.slots.beginTick(projectId);
  // CI on the default branch is read from GitHub again, once for the whole tick (`main-ci.ts`).
  ctx.mainCi.beginTick(projectId);
  // Failed items whose issue was closed on GitHub have nothing left to decide: they settle
  // first, so none of them is put back or waits on a person.
  settleClosedIssues(ctx, project);
  await settleMovedRepo(ctx, project);
  await settleTrust(ctx, project);
  // Records of holds whose label is gone (or whose issue closed) are dropped (`hold.ts`).
  loop = settleHolds(ctx, projectId, loop);
  // Sessions that started after their runner left the start unanswered are adopted by the work
  // still waiting for them, or stopped when another took their place (`late-start.ts`), before
  // anything below replaces them.
  await settleLateStarts(ctx, project, loop).catch((error: unknown) =>
    ctx.log?.(`factory: sessions that started late: ${errorMessage(error)}`),
  );
  // Items that failed for a reason outside their code go back by themselves (builders that
  // must carry on wait until after the reviews, fixes and rebases, below). While the factory
  // drains (`drain.ts`), only the drain's own work does.
  const failedAtStart = new Set(ctx.store.items(projectId, ["failed"]).map((i) => i.id));
  const drainedAtStart = loop.drain ? new Set(loop.drain.itemIds) : undefined;
  loop = await recoverInfraFailures(ctx, project, loop, { resume: false, only: drainedAtStart });
  // Work that reached the per-item spend cap stops before it takes another step, also while
  // paused or draining (in-flight work moves on then).
  loop = await enforceItemBudgets(ctx, project, loop);
  // A revert whose agent couldn't start starts again, ahead of all other work, also while the
  // regression pauses the loop (`revert-start.ts`).
  loop = await startQueuedReverts(ctx, project, loop);
  // Issues edited while their work is under way are noted on the item and the reviewer's brief
  // (`issue-text.ts`); the work itself is not changed in the middle.
  await settleIssueChanges(ctx, project).catch((error: unknown) =>
    ctx.log?.(`factory: issue text check: ${errorMessage(error)}`),
  );
  // Items already in flight move on even while paused (merges stay blocked, reverts excepted).
  // Watch merges first, then builds, then verification, so a PR found while building is
  // verified in the same step and a fresh merge is watched from the next one. Then the merge
  // queue merges every PR that is ready (`queue-pass.ts`), and the PRs of failed and escalated
  // items, which wait for a person, are kept free of conflicts.
  for (const stage of ["watching", "building", "verifying", ...OWNED_STAGES] as const) {
    assertRunning(ctx, projectId);
    const inStage = ctx.store.items(projectId, [stage]);
    for (const item of stage === "watching" ? inMergeOrder(inStage) : inStage) {
      loop = await step(ctx, item, loop, () => {
        if (stage === "building") return advanceBuilding(ctx, project, loop, item);
        if (stage === "verifying") return advanceVerifying(ctx, project, loop, item);
        if (stage === "watching") return advanceWatching(ctx, project, loop, item);
        return advanceOwned(ctx, project, loop, item);
      });
    }
    if (stage === "verifying") loop = await advanceQueue(ctx, project, loop);
  }
  assertRunning(ctx, projectId);
  // A regression pause with no revert on its way any more ends once CI on the default branch is
  // green again, whatever fixed it (`revert.ts`).
  loop = await resumeWhenGreen(ctx, project, loop);
  // Work whose revert merged (and CI on the default branch is green again) goes back to its
  // builder as a revise round (`revert.ts`), also while paused, like any revise round.
  await reviseAfterReverts(ctx, project).catch((error: unknown) =>
    ctx.log?.(`factory: revise rounds after reverts: ${errorMessage(error)}`),
  );
  // PRs a rebuild or an integrator replaced are closed, whatever their item's stage by now.
  await closeReplacedPrs(ctx, project).catch((error: unknown) =>
    ctx.log?.(`factory: closing replaced PRs: ${errorMessage(error)}`),
  );
  // PRs opened before their spec was approved: adopted after it, or closed once the work stopped.
  await closeEarlyPrs(ctx, project).catch((error: unknown) =>
    ctx.log?.(`factory: settling PRs opened before the spec: ${errorMessage(error)}`),
  );
  // Merged work's review follow-ups are held for the scout or become issues (dark factory), also
  // while paused.
  await fileDueFollowUps(ctx, project, loop).catch((error: unknown) =>
    ctx.log?.(`factory: filing follow-ups: ${errorMessage(error)}`),
  );
  // Finished work gives back its sessions and worktrees, also while paused; once after the
  // upgrade, so do the failed sessions earlier versions left behind (#411).
  archiveFinished(ctx, projectId);
  loop = sweepFailedSessions(ctx, projectId, loop);
  // Requests to approve a spec that waits for nothing any more are resolved.
  settleSpecInbox(ctx, projectId);
  // The one "N merges to spot-check" item follows the merges set aside and the checks recorded.
  settleSpotCheckInbox(ctx, project);
  // A drain whose work is all done stops the loop here (also while paused).
  if (loop.drain) {
    loop = await advanceDrain(ctx, project, loop);
    if (loop.state === "stopped") return save(ctx, loop, now);
  }

  if (loop.state !== "paused") {
    const spend = budgetSpend(ctx, projectId, project.factoryLimits);
    const over = budgetExceeded(spend, project.factoryLimits);
    if (over) loop = { ...loop, state: "paused", pausedReason: over };
  }
  if (loop.state === "paused") return save(ctx, loop, now);

  // While draining nothing new is taken on: no intake, no classification, no scout, and only
  // the drain's own items may claim an agent (a fresh builder after its builder was lost, or a
  // rebuild). The slot order (`slots.ts`) is the same; nothing else is in it.
  assertRunning(ctx, projectId);
  const drained = loop.drain ? new Set(loop.drain.itemIds) : undefined;
  if (!drained) {
    loop = await intakeIssues(ctx, project, loop);
    loop = await intakeFailedChecks(ctx, project, loop);
    await classifyPending(ctx, project);
  }
  // Builders of work that failed for a reason outside its code, or whose builder was marked
  // failed by a message racing its turn, carry on: ahead of new work for the free agents.
  const resumable = drained ? new Set([...failedAtStart].filter((id) => drained.has(id))) : null;
  loop = await recoverInfraFailures(ctx, project, loop, {
    resume: true,
    only: resumable ?? failedAtStart,
  });
  await recoverTurnRaceFailures(ctx, project, loop, drained);
  await assignAgents(ctx, project, loop, drained);
  if (project.autonomyMode === "dark_factory" && !drained) {
    loop = await advanceScout(ctx, project, loop);
  }
  assertRunning(ctx, projectId);
  return save(ctx, { ...loop, state: deriveState(ctx, projectId, loop) }, now);
}

/** One item's step: an error is noted on the item and never stops the tick. */
async function step(
  ctx: FactoryContext,
  item: FactoryItem,
  loop: FactoryLoop,
  run: () => Promise<FactoryLoop>,
): Promise<FactoryLoop> {
  assertRunning(ctx, item.projectId);
  try {
    return await run();
  } catch (error) {
    if (error instanceof FactoryStopped) throw error;
    ctx.log?.(`factory: ${item.id}: ${errorMessage(error)}`);
    ctx.store.updateItem(item.id, (i) => ({ ...i, note: `Loop error: ${errorMessage(error)}` }));
    return loop;
  }
}

/** Ticks that change nothing append nothing (the status shows the tick time from memory). */
function save(ctx: FactoryContext, loop: FactoryLoop, now: Date): FactoryLoop {
  if (loop.state === "stopped" && loop.scout.pendingManualRoundAt) {
    const { pendingManualRoundAt: _pending, ...scout } = loop.scout;
    loop = { ...loop, scout };
  }
  pruneHeldFollowups(ctx, loop);
  return ctx.store.saveTick(loop, now.toISOString());
}

/** The loop state the panel shows: draining, else the most advanced stage with work in it. */
function deriveState(ctx: FactoryContext, projectId: string, loop: FactoryLoop): FactoryLoopState {
  if (loop.drain) return "draining";
  const active = ctx.store.items(projectId, ["building", "verifying", "watching"]);
  if (active.some((i) => i.stage === "verifying" || i.stage === "watching")) return "verifying";
  if (active.some((i) => i.stage === "building")) return "building";
  if (loop.scout.round) return "discovering";
  return "idle";
}
