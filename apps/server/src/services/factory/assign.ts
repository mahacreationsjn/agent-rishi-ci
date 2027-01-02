import type { FactoryItem, FactoryLoop, Project } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { chooseAgent } from "./agent-choice";
import { closedIssueOf } from "./closed-issues";
import { type FactoryContext, visionOf } from "./context";
import { resolveBuilderWanted } from "./cost-routing";
import { itemHeld } from "./hold";
import { prepareItemForStart } from "./issue-text";
import { briefLessons } from "./lessons";
import { openPrFiles, scheduleOrder } from "./overlap";
import { mayBuild, queueOrder } from "./policy";
import { claimSlot } from "./slots";
import { FactoryStopped } from "./stopped";
import { mayAutoMerge } from "./trust";
import { finishesOpenWork, unopenedBuilds, wipOf, wipText } from "./wip";

/** Notes the scheduler writes on queued items (replaced or cleared as things change). */
export const HOLD_NOTE = /^(Waiting: finishing open work|Deferred: likely overlaps)/;

/** Say why a queued item waits (`note`), or clear such a note once it no longer holds (null). */
export function scheduleNote(ctx: FactoryContext, itemId: string, note: string | null): void {
  ctx.store.updateItem(
    itemId,
    (i) => {
      if (note) return { ...i, note };
      return i.note && HOLD_NOTE.test(i.note) ? { ...i, note: null } : i;
    },
    { touch: false },
  );
}

/** While auto-merge is on: merges today plus work in flight stay under the daily merge cap. */
export function underMergeCap(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
) {
  if (!mayAutoMerge(item, project.factoryLimits)) return true;
  const inFlight = ctx.store
    .items(project.id, ["building", "verifying"])
    .filter((i) => mayAutoMerge(i, project.factoryLimits)).length;
  return mayBuild(loop.mergesToday, inFlight, project.factoryLimits);
}

/**
 * The orchestrator of the swarm: give queued items to free agents, within the agent limit (new
 * builds come after reviews, fixes and rebases, `slots.ts`), the work-in-progress limit
 * (`wip.ts`) and, while auto-merge is on, the daily merge cap. Items that clearly overlap an open
 * PR wait behind those that don't (`overlap.ts`). An item whose issue was closed meanwhile stops.
 * Every build that will open a PR takes room under the work-in-progress limit, those started
 * earlier and those this tick starts, so the limit is never overshot. While draining, `only` the
 * drain's items are considered; the rest of the queue is left as it is. Queued reverts aren't
 * builds: they start first, on their own (`revert-start.ts`).
 */
export async function assignAgents(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  only?: ReadonlySet<string>,
) {
  const wip = wipOf(ctx, project, loop);
  let building = unopenedBuilds(ctx, project.id);
  const queued = ctx.store
    .items(project.id, ["backlog"])
    // A held item stays parked until its issue is released (`hold.ts`).
    .filter((i) => i.source !== "revert" && (!only || only.has(i.id)) && !itemHeld(ctx, i));
  const queue = scheduleOrder(queued.sort(queueOrder), openPrFiles(ctx, project));
  const vision = visionOf(project).text;
  let full = false;
  for (const { item, overlap } of queue) {
    if (closedIssueOf(ctx, project.id, item)) {
      ctx.store.updateItem(item.id, (i) => ({
        ...i,
        stage: "rejected",
        reason: "The issue was closed on GitHub",
        finishedAt: ctx.now().toISOString(),
      }));
      continue;
    }
    const takesRoom = !finishesOpenWork(ctx, item);
    if (takesRoom && wip.openPrs + building >= wip.limit) {
      scheduleNote(ctx, item.id, `Waiting: ${wipText(wip, building).replace(/^F/, "f")}`);
      continue;
    }
    if (!full && underMergeCap(ctx, project, loop, item)) {
      if (claimSlot(ctx, project, "build", `build:${item.id}`, { ordered: true })) {
        const started = await startBuilder(ctx, project, item, vision, loop);
        if (started && takesRoom) building++;
        continue;
      }
      full = true;
    }
    const deferred =
      overlap && `Deferred: likely overlaps open PR #${overlap.pr} (${overlap.path})`;
    scheduleNote(ctx, item.id, deferred || null);
  }
}

/**
 * Start a builder for a queued item; true when the item is building. Docs items build on the
 * docs builder's provider and model when one is chosen, the rest on the builder's
 * (`agent-choice.ts`); an unavailable provider is skipped, and with none available it waits.
 */
export async function startBuilder(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
  vision: string,
  loop: FactoryLoop,
): Promise<boolean> {
  const wanted = await resolveBuilderWanted(ctx, project, item, loop.tuning);
  const choice = chooseAgent(ctx, project, wanted, "build");
  if ("waiting" in choice) {
    ctx.store.updateItem(item.id, (i) => ({ ...i, note: choice.waiting }));
    return false;
  }
  const { provider, model } = choice;
  try {
    const ready = await prepareItemForStart(ctx, project.id, item);
    if (!ready.start) {
      if (ready.note) {
        ctx.store.updateItem(item.id, (i) => ({ ...i, note: ready.note }));
      }
      return false;
    }
    item = ready.item;
    const lessons = await briefLessons(ctx, item, "builder");
    const res = await ctx.sessions.startBuilder(
      item,
      vision,
      provider,
      model,
      lessons,
      loop.tuning.relatedTests,
    );
    if (res.status === "conflict") {
      const other = res.existing.map((w) => w.workKey).join(", ");
      ctx.store.updateItem(item.id, (i) => ({
        ...i,
        note: `Waiting: overlaps running work (${other})`,
      }));
      return false;
    }
    if (res.status === "queued" && res.heldBy?.length) {
      scheduleNote(ctx, item.id, res.heldBy[0]?.reason ?? "Held by Usage");
      return false;
    }
    if (res.status !== "started" && res.status !== "queued") return false;
    const session = ctx.repo.find(res.sessionId)?.session;
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      stage: "building",
      builderSessionId: res.sessionId,
      builderProvider: session?.provider ?? (provider === "auto" ? null : provider),
      note: ready.note,
    }));
    return true;
  } catch (error) {
    if (error instanceof FactoryStopped) throw error;
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      note: `Build not started: ${errorMessage(error)}`,
    }));
    return false;
  }
}
