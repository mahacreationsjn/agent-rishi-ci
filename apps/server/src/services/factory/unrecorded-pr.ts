import { type FactoryItem, type GitHubPrRef, specHeld } from "@agent-rishi/contracts";
import type { FactoryContext } from "./context";
import { specOwed } from "./spec-approval";
import { builderOpenPr } from "./spec-early-pr";

/** The open PR of an item that stopped before it recorded it; null for one of an unapproved spec. */
export function unrecordedPr(ctx: FactoryContext, item: FactoryItem): GitHubPrRef | null {
  if (item.pr || specHeld(item) || specOwed(ctx, item)) return null;
  const builder = item.builderSessionId ? ctx.repo.find(item.builderSessionId)?.session : undefined;
  return builder ? builderOpenPr(ctx, item.projectId, builder) : null;
}

/**
 * An item being built whose builder already opened its PR, moved on to verification with it. The
 * loop does that once the builder's turn ends; what ends the turn early (the kill switch, the
 * spend cap) must do it too, or the work is built again from the start and gets a second PR.
 * Null when there is no open PR, or its spec isn't approved yet.
 */
export function verifyOpenedPr(ctx: FactoryContext, item: FactoryItem): FactoryItem | null {
  const pr = item.stage === "building" ? unrecordedPr(ctx, item) : null;
  if (!pr) return null;
  const at = ctx.now().toISOString();
  return ctx.store.updateItem(item.id, (i) => ({
    ...i,
    stage: "verifying",
    pr,
    note: null,
    nudges: { ...i.nudges, verifying: at },
  }));
}
