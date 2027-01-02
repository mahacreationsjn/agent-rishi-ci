import {
  FACTORY_FAILURE_INBOX_PREFIX,
  type FactoryFailureKind,
  type FactoryItem,
  type FactoryLoop,
} from "@agent-rishi/contracts";
import { type FactoryContext, factoryNotice, pauseLoop, raiseInbox } from "./context";
import type { FactoryPr } from "./github-port";
import { escalatedInboxId } from "./merge";
import { changedPaths, judgmentFiles, shouldPause } from "./policy";
import { isDarkFactory, raiseStuck, recordStuckDecision } from "./stuck";

/** Nudge prefix recording the head commit an escalation asked a person to merge. */
export const ESCALATED_HEAD_PREFIX = "escalated_head_";

/** The head commit the item's escalation asked about; null when unrecorded (legacy item). */
export function escalatedHead(item: Pick<FactoryItem, "nudges">): string | null {
  const key = Object.keys(item.nudges).find((k) => k.startsWith(ESCALATED_HEAD_PREFIX));
  return key ? key.slice(ESCALATED_HEAD_PREFIX.length) : null;
}

/** Return `nudges` without any `escalated_head_*` entry. */
export function withoutEscalatedHead(nudges: FactoryItem["nudges"]): FactoryItem["nudges"] {
  return Object.fromEntries(
    Object.entries(nudges).filter(([k]) => !k.startsWith(ESCALATED_HEAD_PREFIX)),
  );
}

function summarizeChecked(
  item: FactoryItem,
  checks: FactoryItem["checks"],
  headSha: string | null,
): string {
  const ci = checks.find((c) => c.name === "ci");
  const ciText =
    ci?.state === "pass"
      ? `CI passed on ${headSha ? headSha.slice(0, 7) : "the head commit"}`
      : ci?.state === "skipped"
        ? "CI skipped (no CI configured; requireCi is off)"
        : `CI: ${ci?.state ?? "unknown"}`;
  const review = checks.find((c) => c.name === "review");
  const by = item.reviewerProvider ? ` by ${item.reviewerProvider}` : "";
  const reviewText =
    review?.state === "skipped"
      ? "Review: skipped (docs-only change)"
      : item.review
        ? `Review: ${item.review.verdict}${by}`
        : `Review: ${review?.state ?? "unknown"}${by}`;
  return `Checked: ${ciText}; ${reviewText}.`;
}

/**
 * Mark an item failed and count it; pauses the loop after too many failures in a row. `kind`
 * says why (`checks` by default): an `infrastructure` failure (outside the item's code) never
 * counts towards the pause, and the loop puts it back by itself once the cause is gone
 * (`recover.ts`).
 */
export function failItem(
  ctx: FactoryContext,
  loop: FactoryLoop,
  item: FactoryItem,
  reason: string,
  /** `countsAsFailure: false` keeps it out of the failure streak that pauses the loop. */
  opts: { countsAsFailure?: boolean; notify?: boolean; kind?: FactoryFailureKind } = {},
): FactoryLoop {
  const at = ctx.now().toISOString();
  const kind = opts.kind ?? "checks";
  ctx.store.updateItem(item.id, (i) => ({
    ...i,
    stage: "failed",
    reason,
    failureKind: kind,
    note: null,
    finishedAt: at,
  }));
  if (opts.notify !== false && kind === "checks") {
    raiseInbox(ctx, {
      id: FACTORY_FAILURE_INBOX_PREFIX + item.id,
      kind: "run_failed",
      notify: "needs_you",
      projectId: item.projectId,
      sessionId: item.builderSessionId,
      issue: item.issue,
      pr: item.pr,
      title: `Factory item failed: ${item.title}`,
      body: reason,
    });
  }
  if (opts.notify !== false) {
    factoryNotice(ctx, {
      id: `factory.failed:${item.id}`,
      projectId: item.projectId,
      target: "pm",
      event: "failed",
      title: `Factory item failed: ${item.title}`,
      text:
        kind === "infrastructure"
          ? `${reason}. This is outside its code: the factory puts it back by itself once the cause is gone.`
          : reason,
      itemIds: [item.id],
      wake: false,
    });
  }
  if (opts.countsAsFailure === false || kind !== "checks") return loop;
  const next = { ...loop, consecutiveFailures: loop.consecutiveFailures + 1 };
  const project = ctx.projects.get(item.projectId);
  if (shouldPause(next.consecutiveFailures, project.factoryLimits)) {
    return pauseLoop(
      ctx,
      next,
      `${next.consecutiveFailures} failed merge checks or reverts in a row`,
      {
        inbox: true,
        items: [item],
      },
    );
  }
  return next;
}

/**
 * A protected area was touched: hand the PR to a human and never merge it. Truly stuck
 * (`failureKind: stuck`), so one of the few things that reach the PM and the inbox (a recorded
 * decision, in a dark factory). The loop still owns the PR: it keeps it free of conflicts until
 * a person merges or closes it.
 */
export function escalate(
  ctx: FactoryContext,
  loop: FactoryLoop,
  item: FactoryItem,
  checks: FactoryItem["checks"],
  pr?: FactoryPr,
): FactoryLoop {
  const escalateDetails = checks
    .filter((c) => c.escalate)
    .map((c) => c.detail)
    .filter((d): d is string => Boolean(d));
  const protectedLine = escalateDetails.length > 0 ? escalateDetails.join("; ") : "Needs a human";
  const headSha =
    pr?.headSha ??
    Object.keys(item.nudges)
      .find((k) => k.startsWith("head_"))
      ?.slice(5) ??
    null;
  const project = ctx.projects.get(item.projectId);
  const judging = pr ? judgmentFiles(changedPaths(pr), project.visionPath) : [];
  const judgingLine =
    judging.length > 0
      ? `Changes what judges pull requests: ${judging.slice(0, 5).join(", ")}${judging.length > 5 ? ` and ${judging.length - 5} more` : ""}.`
      : null;
  const checkedLine = summarizeChecked(item, checks, headSha);
  const reason = judgingLine ? `${judgingLine}\n${protectedLine}` : protectedLine;
  const details = [...(judgingLine ? [judgingLine] : []), `${protectedLine}.`, checkedLine].join(
    "\n",
  );
  const at = ctx.now().toISOString();
  const current = ctx.store.updateItem(item.id, (i) => {
    const nextNudges = withoutEscalatedHead(i.nudges);
    if (headSha) nextNudges[`${ESCALATED_HEAD_PREFIX}${headSha}`] = at;
    return {
      ...i,
      stage: "escalated",
      reason,
      failureKind: "stuck",
      note: null,
      finishedAt: at,
      nudges: nextNudges,
    };
  });
  const keep = "Until then the factory keeps the pull request free of merge conflicts.";
  if (isDarkFactory(ctx, item.projectId)) {
    recordStuckDecision(ctx, current, {
      question: `Merge pull request #${item.pr?.number ?? "?"} (${item.title}), which touches a protected area?`,
      decision: "Left for you: the factory never merges changes to protected areas",
      why: `${details}\n${keep}`,
    });
  } else {
    raiseInbox(ctx, {
      id: escalatedInboxId(item.id),
      kind: "pr_review",
      notify: "needs_you",
      priority: "high",
      projectId: item.projectId,
      sessionId: item.builderSessionId,
      issue: item.issue,
      pr: item.pr,
      title: `Factory PR needs you: ${item.title}`,
      body: `${details}\n\nThe factory never merges changes to protected areas; review and merge it yourself or close it. ${keep}`,
    });
  }
  factoryNotice(ctx, {
    id: `factory.escalated:${item.id}`,
    projectId: item.projectId,
    target: "pm",
    event: "escalated",
    title: `Escalated to the user: ${item.title}`,
    text: details,
    itemIds: [item.id],
  });
  return loop;
}

/**
 * The item is truly stuck (it used its rebuild, or CI can never run): it fails as `stuck`,
 * which never counts towards the pause, and the user and the PM hear about it.
 */
export function markStuck(
  ctx: FactoryContext,
  loop: FactoryLoop,
  item: FactoryItem,
  reason: string,
  action: string,
): FactoryLoop {
  const next = failItem(ctx, loop, item, reason, { kind: "stuck", notify: false });
  raiseStuck(ctx, ctx.store.item(item.id) ?? item, reason, action);
  return next;
}
