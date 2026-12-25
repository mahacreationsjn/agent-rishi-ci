import type { FactoryItem, Project } from "@agent-rishi/contracts";
import { baseBranchOf, type FactoryContext } from "./context";
import { overBudgetNote, overItemBudget } from "./item-budget";
import { failItem, markStuck } from "./outcomes";
import { revertedPrompt } from "./prompts-revert";
import { isReReviewRecord } from "./rereview";
import { isBusy } from "./session-state";
import { claimSlot } from "./slots";
import { REVERTED_AT } from "./stats";
import { AFTER_REVERT, FOLLOW_UPS_DUE, FOLLOW_UPS_HELD } from "./store";

/** Reverted work goes back to its builder once (§10.1, after a merge). */

export const AFTER_REVERT_DUE = "after_revert_due";

/** On the reverted item: the checks that failed on its merge commit, `failed_on_main:<names>`. */
export const FAILED_ON_MAIN = "failed_on_main:";

/**
 * The nudges a reverted item's revise round starts from: its revise rounds, automatic re-reviews,
 * PRs still to close and follow-ups still to file or held for the scout are kept; the merge's own
 * marks (its queue place, the merges it stacked on, its heads and approvals) are dropped, so the
 * new PR starts afresh and its merge isn't judged against the old one's.
 */
export function reviseNudges(nudges: FactoryItem["nudges"]): FactoryItem["nudges"] {
  return Object.fromEntries(
    Object.entries(nudges).filter(
      ([k]) =>
        k.startsWith("fix_") ||
        k.startsWith("supersede_") ||
        k.startsWith(FAILED_ON_MAIN) ||
        k === FOLLOW_UPS_DUE ||
        k === FOLLOW_UPS_HELD ||
        k === REVERTED_AT ||
        k === AFTER_REVERT ||
        (isReReviewRecord(k) && !k.startsWith("verdict_")),
    ),
  );
}

/**
 * Reverted work whose revert landed goes back to its builder as a revise round, with the CI
 * failure on the default branch: once per item (reverted again, it stays reverted), and only
 * while its builder session exists (otherwise it fails, and Retry builds it again). Waking the
 * builder takes a free agent, like any revise round (`slots.ts`); until then it waits.
 */
export async function reviseAfterReverts(ctx: FactoryContext, project: Project): Promise<void> {
  for (const item of ctx.store.items(project.id, ["reverted"])) {
    if (item.nudges[AFTER_REVERT_DUE]) await reviseAfterRevert(ctx, project, item);
  }
}

export async function reviseAfterRevert(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
): Promise<void> {
  const branch = baseBranchOf(project);
  const without = (n: FactoryItem["nudges"]) => {
    const { [AFTER_REVERT_DUE]: _due, ...rest } = n;
    return rest;
  };
  if (item.nudges[AFTER_REVERT]) {
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      note: `Reverted again after CI on ${branch} failed; it went back to its builder once already, so it stays reverted`,
      nudges: without(i.nudges),
    }));
    return;
  }
  const builder = item.builderSessionId ? ctx.repo.find(item.builderSessionId)?.session : undefined;
  if (!builder) {
    ctx.store.updateItem(item.id, (i) => ({ ...i, nudges: without(i.nudges) }));
    const loop = ctx.store.loopOrNew(project.id, ctx.now());
    failItem(
      ctx,
      loop,
      item,
      `Reverted after CI on ${branch} failed, and its builder session is gone: Retry builds it again`,
      { countsAsFailure: false },
    );
    return;
  }
  const over = overItemBudget(ctx, project, item);
  if (over) {
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      note: overBudgetNote(over),
      nudges: without(i.nudges),
    }));
    const loop = ctx.store.loopOrNew(project.id, ctx.now());
    markStuck(
      ctx,
      loop,
      ctx.store.item(item.id) ?? item,
      `Reverted after CI on ${branch} failed, and it is over its cap (${over})`,
      "Raise the per-item cap in the factory settings and retry the item, or fix it yourself.",
    );
    return;
  }
  if (
    !isBusy(builder) &&
    !claimSlot(ctx, project, "repair", `repair:${item.id}`, { wake: builder.id })
  ) {
    const note = "Back to its builder after the revert: waiting for a free agent";
    ctx.store.updateItem(item.id, (i) => ({ ...i, note }), { touch: false });
    return;
  }
  const revert = ctx.store.items(project.id, ["merged"]).find((i) => i.revertOf === item.id);
  const failed = failedOnMain(item);
  const at = ctx.now().toISOString();
  const n = item.attempts + 1;
  const prNumber = item.pr?.number ?? 0;
  const revertPr = revert?.pr ? ` #${revert.pr.number}` : "";
  // Told first: a message that fails is sent again on the next tick, with the item unchanged.
  const result = await ctx.sessions.message(
    builder.id,
    revertedPrompt({
      branch,
      prNumber,
      mergeSha: item.mergeSha ?? "",
      failed,
      revertPr: revert?.pr?.number ?? null,
      revertSha: revert?.mergeSha ?? null,
    }),
    `${item.id}:reverted:${n}`,
  );
  if (result.heldBy?.length || result.awaitingFactoryAdmission) {
    ctx.slots.releaseWake(project.id, builder.id);
    return;
  }
  ctx.store.updateItem(item.id, (i) => ({
    ...i,
    stage: "building",
    attempts: n,
    review: null,
    checks: [],
    reason: null,
    failureKind: null,
    // A stop recorded before it merged (`stops.ts`) is over: the builder is told to carry on.
    stop: null,
    note: `Revise round ${n} after the revert: CI on ${branch} failed after #${prNumber} merged${failed.length ? ` (${failed.join(", ")})` : ""}; reverted in${revertPr || " a revert"}`,
    // The reverted merge's record (`mergeSha`, `mergedAt`, `mergePath`) stays until it merges
    // again, so the figures and the digest still count that merge and its revert (`stats.ts`).
    finishedAt: null,
    // Archived again by cleanup once it finishes.
    sessionsArchivedAt: null,
    nudges: {
      ...reviseNudges(i.nudges),
      [`fix_${n}`]: at,
      [AFTER_REVERT]: at,
      ...(i.reviewerSessionId ? { rereview_pending: at } : {}),
    },
  }));
}

export function failedOnMain(item: FactoryItem): string[] {
  const key = Object.keys(item.nudges).find((k) => k.startsWith(FAILED_ON_MAIN));
  return key ? key.slice(FAILED_ON_MAIN.length).split(",").filter(Boolean) : [];
}
