import { isFactoryMode } from "@agent-rishi/contracts";
import { ServiceError } from "../errors";
import { approvalCovers } from "./approval";
import type { FactoryContext } from "./context";
import { isElsewhere } from "./standing";
import { mayAutoMerge } from "./trust";

/**
 * Stop now (§10.1) while a tick is running. A tick takes minutes, and reads the project once at its
 * start, so whatever it is about to do that can't be taken back (start or wake an agent, merge)
 * asks here first, with the switches as they are at that moment.
 */

/** A kill switch went on while the tick ran: it ends where it is. */
export class FactoryStopped extends ServiceError {
  constructor() {
    super(409, "factory_stopped", "The factory was stopped");
    this.name = "FactoryStopped";
  }
}

type Switches = Pick<FactoryContext, "projects" | "settings">;

/** Whether the project's kill switch, or the global one, is on now. */
export function isStopped(ctx: Switches, projectId: string): boolean {
  return ctx.projects.get(projectId).killSwitch || ctx.settings.get().factory.killSwitch;
}

/** Throws `FactoryStopped` when a kill switch is on now. */
export function assertRunning(ctx: Switches, projectId: string): void {
  if (isStopped(ctx, projectId)) throw new FactoryStopped();
}

/**
 * Why a queued pull request may not merge by itself any more, though it could when the pass over
 * the queue began: read right before the merge call. Null when it still may.
 */
export function mergeHeld(
  ctx: Switches & Pick<FactoryContext, "store">,
  projectId: string,
  itemId: string,
  sha: string | null,
): string | null {
  assertRunning(ctx, projectId);
  const project = ctx.projects.get(projectId);
  const item = ctx.store.item(itemId);
  if (!isFactoryMode(project.autonomyMode) || project.archivedAt) return "the factory is off";
  if (!project.factoryLimits.autoMerge) return "automatic merging is off";
  if (item?.stage !== "verifying" || !mayAutoMerge(item, project.factoryLimits))
    return "its item isn't waiting to merge any more";
  if (isElsewhere(project, item)) return "the project moved to another repository";
  if (!sha || !approvalCovers(item, sha)) return "its approval no longer covers this commit";
  return null;
}
