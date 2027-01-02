import type {
  FactoryItem,
  FactoryLoop,
  FactoryUnrelatedCiReport,
  GitHubPrRef,
  Project,
  Session,
  UnrelatedCiRerun,
} from "@agent-rishi/contracts";
import { badRequest, errorMessage } from "../errors";
import { CI_KICK_NUDGE } from "./ci-kick";
import { redactCiText } from "./ci-logs";
import type { FactoryContext } from "./context";
import type { FactoryPr } from "./github-port";
import { stopBeforeAgentTurn } from "./item-budget";
import { prGone } from "./pr-gone";
import { fixPrompt } from "./prompts";
import { repairSlot } from "./rebase";
import { reviseRoundsAllowed } from "./rereview";
import {
  actionsRunIdsToRerun,
  compactCiFailures,
  formatFlakeWithReason,
  summarizeCiFailures,
  unrelatedCiBlock,
} from "./unrelated-ci-format";

export { compactCiFailures, formatFlakeWithReason, summarizeCiFailures, unrelatedCiBlock };

/**
 * Unrelated CI failures reported by a builder (`factory_report_unrelated_ci`) and the
 * unchanged-head guard for CI revise rounds. Persisted on `FactoryItem` JSON fields so state
 * survives restarts and infra recoveries without a Drizzle migration.
 */

export const CI_FALLBACK_FROM = "ci_fallback_from_";

function builderItem(ctx: FactoryContext, session: Session): FactoryItem {
  const item = session.projectId
    ? ctx.store
        .items(session.projectId, ["building"])
        .find((i) => i.builderSessionId === session.id)
    : undefined;
  if (!item) throw badRequest("You are not building a factory work item", "not_a_builder");
  return item;
}

/** `factory_report_unrelated_ci`: refund a CI-only round and queue one rerun without holding a slot. */
export function reportUnrelatedCi(
  ctx: FactoryContext,
  session: Session,
  report: FactoryUnrelatedCiReport,
): { recorded: true; message: string } {
  const item = builderItem(ctx, session);
  if (!item.pr) throw badRequest("This item has no open pull request", "no_open_pr");
  const revise = item.ciRevise;
  if (!revise) {
    throw badRequest("This item is not in a revise round for a failing CI check", "no_ci_revise");
  }
  const headSha = revise.headSha;
  const existing = item.unrelatedCiReruns?.[headSha];
  if (existing) {
    throw badRequest(
      `An unrelated-CI rerun was already used for head ${headSha.slice(0, 7)} (status: ${existing.status}). This failure now counts as a real failure: fix it in code.`,
      "unrelated_ci_already_used",
    );
  }
  if (!revise.ciOnly) {
    throw badRequest(
      "Other checks besides CI also failed in this revise round. Fix those first; you can report CI as unrelated only when CI is the sole failing check.",
      "not_ci_only",
    );
  }
  const at = ctx.now().toISOString();
  const claim: UnrelatedCiRerun = {
    status: "pending_rerun",
    failingTest: report.failingTest,
    localCheck: report.localCheck,
    reason: report.reason,
    firstFailureSummary: revise.failureSummary || report.failingTest,
    firstFailures: revise.failures,
    secondFailureSummary: null,
    method: null,
    runIds: [],
    refusedReason: null,
    sawPending: false,
    fallbackFromHead: null,
    claimedAt: at,
    requestedAt: null,
    rerunAt: null,
    resolvedAt: null,
  };
  ctx.store.updateItem(item.id, (i) => {
    const round = i.ciRevise?.round ?? revise.round;
    const refunded = i.attempts === round ? Math.max(0, i.attempts - 1) : i.attempts;
    const { [`fix_${round}`]: _fix, ready: _ready, ...nudges } = i.nudges;
    const restoredReview =
      !i.review && revise.priorReview?.verdict === "approve" ? revise.priorReview : i.review;
    return {
      ...i,
      stage: "verifying",
      attempts: refunded,
      review: restoredReview,
      ciRevise: null,
      note: `CI failure reported as unrelated to this change; requesting a rerun on ${headSha.slice(0, 7)}`,
      nudges: { ...nudges, verifying: at },
      unrelatedCiReruns: { ...(i.unrelatedCiReruns ?? {}), [headSha]: claim },
    };
  });
  return {
    recorded: true,
    message: `Recorded for head ${headSha.slice(0, 7)}. No revise round is counted. Agent Rishi will rerun the failed CI jobs once (or re-trigger CI when jobs cannot be rerun) and wait for the result without holding your slot. Call \`finish\` now.`,
  };
}

function propagateFallbackRerun(item: FactoryItem, headSha: string): FactoryItem | null {
  if (!headSha || item.unrelatedCiReruns?.[headSha]) return null;
  const key = Object.keys(item.nudges).find((k) => k.startsWith(CI_FALLBACK_FROM));
  if (!key) return null;
  const fromSha = key.slice(CI_FALLBACK_FROM.length);
  if (fromSha === headSha) return null;
  const source = item.unrelatedCiReruns?.[fromSha];
  if (source?.method !== "ci_kick" || source.status !== "running") return null;
  return {
    ...item,
    nudges: Object.fromEntries(Object.entries(item.nudges).filter(([k]) => k !== key)),
    unrelatedCiReruns: {
      ...(item.unrelatedCiReruns ?? {}),
      [headSha]: { ...source, sawPending: false, fallbackFromHead: fromSha },
    },
  };
}

function updateRerun(
  ctx: FactoryContext,
  item: FactoryItem,
  headSha: string,
  patch: Partial<UnrelatedCiRerun>,
  extra?: (i: FactoryItem) => Partial<FactoryItem>,
): FactoryItem {
  return ctx.store.updateItem(item.id, (i) => {
    const cur = i.unrelatedCiReruns?.[headSha];
    if (!cur) return i;
    const next: UnrelatedCiRerun = { ...cur, ...patch };
    const reruns: Record<string, UnrelatedCiRerun> = {
      ...(i.unrelatedCiReruns ?? {}),
      [headSha]: next,
    };
    if (next.fallbackFromHead && next.status === "passed") {
      const origin = reruns[next.fallbackFromHead];
      if (origin && origin.status === "running") {
        reruns[next.fallbackFromHead] = {
          ...origin,
          status: "passed",
          resolvedAt: next.resolvedAt ?? ctx.now().toISOString(),
        };
      }
    }
    return { ...i, ...(extra ? extra(i) : {}), unrelatedCiReruns: reruns };
  });
}

export interface UnrelatedCiAdvance {
  item: FactoryItem;
  pendingRerun: boolean;
  fallbackKick: boolean;
  flakyReason: string | null;
}

/** Advance persisted unrelated-CI rerun state during `advanceVerifying`. */
export async function advanceUnrelatedCi(
  ctx: FactoryContext,
  project: Project,
  _loop: FactoryLoop,
  item: FactoryItem,
  pr: FactoryPr,
): Promise<UnrelatedCiAdvance> {
  const headSha = pr.headSha ?? "";
  if (!headSha) return { item, pendingRerun: false, fallbackKick: false, flakyReason: null };
  if (propagateFallbackRerun(item, headSha)) {
    item = ctx.store.updateItem(item.id, (i) => propagateFallbackRerun(i, headSha) ?? i);
  }
  const entry = item.unrelatedCiReruns?.[headSha];
  if (!entry) return { item, pendingRerun: false, fallbackKick: false, flakyReason: null };
  const now = ctx.now();
  const at = now.toISOString();

  if (entry.status === "pending_rerun") {
    if (pr.checks === "success") {
      const updated = updateRerun(ctx, item, headSha, { status: "passed", resolvedAt: at }, () => ({
        note: `CI passed on ${headSha.slice(0, 7)} before rerun (builder reported unrelated: ${entry.reason})`,
      }));
      return { item: updated, pendingRerun: false, fallbackKick: false, flakyReason: entry.reason };
    }
    const failures =
      entry.firstFailures.length > 0
        ? entry.firstFailures
        : compactCiFailures(pr.failedCheckDetails ?? []);
    const runIds = actionsRunIdsToRerun(ctx.github.repoSlug?.(project.id) ?? null, failures);
    if (runIds && runIds.length > 0) {
      // Persist "requesting" BEFORE calling GitHub so a restart never triggers a second rerun.
      let updated = updateRerun(
        ctx,
        item,
        headSha,
        { status: "requesting", method: "actions_failed_jobs", runIds, requestedAt: at },
        () => ({
          note: `Requesting rerun of failed CI jobs on ${headSha.slice(0, 7)} (reported unrelated)`,
        }),
      );
      try {
        for (const runId of runIds) await ctx.github.rerunFailedJobs(project.id, runId);
      } catch (error) {
        const why = redactCiText(errorMessage(error)).slice(0, 300) || "request refused";
        updated = updateRerun(
          ctx,
          updated,
          headSha,
          { status: "refused", refusedReason: why, resolvedAt: at },
          () => ({
            note: `Could not rerun failed CI jobs on ${headSha.slice(0, 7)} (${why}); continuing with the usual revise flow`,
          }),
        );
        return { item: updated, pendingRerun: false, fallbackKick: false, flakyReason: null };
      }
      const doneAt = ctx.now().toISOString();
      updated = updateRerun(
        ctx,
        updated,
        headSha,
        { status: "running", rerunAt: doneAt, sawPending: false },
        () => ({
          note: `Waiting for rerun of failed CI jobs on ${headSha.slice(0, 7)} (reported unrelated: ${entry.reason.slice(0, 160)})`,
        }),
      );
      return { item: updated, pendingRerun: true, fallbackKick: false, flakyReason: null };
    }
    const updated = updateRerun(
      ctx,
      item,
      headSha,
      { status: "running", method: "ci_kick", rerunAt: at, sawPending: false },
      (i) => ({
        note: `CI failure reported as unrelated on ${headSha.slice(0, 7)} (no GitHub Actions job can be rerun); triggering a new run`,
        nudges: { ...i.nudges, [CI_KICK_NUDGE]: at, [`${CI_FALLBACK_FROM}${headSha}`]: at },
      }),
    );
    return { item: updated, pendingRerun: true, fallbackKick: true, flakyReason: null };
  }
  if (entry.status === "requesting") {
    const updated = updateRerun(
      ctx,
      item,
      headSha,
      { status: "running", rerunAt: entry.requestedAt ?? at },
      () => ({
        note: `Waiting for CI rerun on ${headSha.slice(0, 7)} (request was already sent before restart)`,
      }),
    );
    return { item: updated, pendingRerun: true, fallbackKick: false, flakyReason: null };
  }
  if (entry.status === "running") {
    const isFallbackKick = entry.method === "ci_kick";
    if (pr.checks === "pending") {
      const updated = entry.sawPending
        ? item
        : updateRerun(ctx, item, headSha, { sawPending: true });
      return { item: updated, pendingRerun: true, fallbackKick: isFallbackKick, flakyReason: null };
    }
    if (pr.checks === "success") {
      const updated = updateRerun(ctx, item, headSha, { status: "passed", resolvedAt: at });
      return { item: updated, pendingRerun: false, fallbackKick: false, flakyReason: entry.reason };
    }
    if (pr.checks === "failure") {
      // The re-trigger is still owed (waiting for a free agent): keep waiting.
      if (isFallbackKick && item.nudges[CI_KICK_NUDGE]) {
        return { item, pendingRerun: true, fallbackKick: true, flakyReason: null };
      }
      // The failure read may predate the rerun (GitHub not yet reporting it, or the kick's new
      // head not yet visible): wait up to the CI grace period on the original head.
      const started = Date.parse(entry.rerunAt ?? entry.requestedAt ?? entry.claimedAt);
      if (!entry.fallbackFromHead && !entry.sawPending && now.getTime() - started < ctx.ciGraceMs) {
        return { item, pendingRerun: true, fallbackKick: isFallbackKick, flakyReason: null };
      }
      const second = summarizeCiFailures(pr.failedChecks, pr.failedCheckDetails);
      const updated = updateRerun(
        ctx,
        item,
        headSha,
        { status: "failed_again", secondFailureSummary: second, resolvedAt: at },
        () => ({
          note: `CI failed again on ${headSha.slice(0, 7)} after rerun (${second}); starting a counted revise round`,
        }),
      );
      return { item: updated, pendingRerun: false, fallbackKick: false, flakyReason: null };
    }
    // No CI on the re-trigger's new head: it gets the time any head has to start (`ciTimedOut`).
    const pendingRerun = !entry.fallbackFromHead;
    return { item, pendingRerun, fallbackKick: isFallbackKick && pendingRerun, flakyReason: null };
  }
  return { item, pendingRerun: false, fallbackKick: false, flakyReason: null };
}

/**
 * Guard in `advanceBuilding`: when a CI revise round ends with an unchanged head and no
 * `factory_report_unrelated_ci` answer, never re-judge the same CI run in `verifying`.
 * Returns `loop` (or a failure result) when handled, or `null` to proceed to `verifying`.
 */
export async function handleUnchangedCiHead(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
  s: Session,
  pr: GitHubPrRef,
  fail: (reason: string) => FactoryLoop | Promise<FactoryLoop>,
): Promise<FactoryLoop | null> {
  const revise = item.ciRevise;
  if (!revise || s.status === "failed" || s.status === "stopped") return null;
  let prDetails: FactoryPr;
  try {
    prDetails = await ctx.github.prDetails(project.id, pr.number);
  } catch (error) {
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      note: `Could not read the PR: ${errorMessage(error)}`,
    }));
    return loop;
  }
  if (prDetails.ref.state === "merged" || prDetails.ref.state === "closed") {
    prGone(ctx, item);
    return loop;
  }
  if (
    !prDetails.headSha ||
    prDetails.headSha !== revise.headSha ||
    prDetails.checks !== "failure"
  ) {
    return null;
  }
  if (item.attempts >= reviseRoundsAllowed(item, loop.tuning.maxFixAttempts)) {
    return fail(
      `ci: head ${revise.headSha.slice(0, 7)} did not change and no unrelated-CI report was submitted after revise round ${item.attempts}`,
    );
  }
  const stopped = await stopBeforeAgentTurn(ctx, project, loop, item);
  if (stopped) return stopped;
  if (!repairSlot(ctx, project, item, s)) {
    ctx.store.updateItem(
      item.id,
      (i) => ({
        ...i,
        note: `Revise round ${i.attempts + 1} (unchanged head ${revise.headSha.slice(0, 7)}): waiting for a free agent`,
      }),
      { touch: false },
    );
    return loop;
  }
  const canReportUnrelated = Boolean(revise.ciOnly && !item.unrelatedCiReruns?.[revise.headSha]);
  const nextRound = item.attempts + 1;
  const result = await ctx.sessions.message(
    s.id,
    fixPrompt(
      item,
      item.checks.filter((c) => c.state === "fail"),
      null,
      prDetails.failedCheckDetails ?? [],
      "",
      {
        canReportUnrelated,
        unchangedHead: revise.headSha,
      },
    ),
    `${item.id}:fix:${nextRound}`,
  );
  if (result.heldBy?.length || result.awaitingFactoryAdmission) {
    ctx.slots.releaseWake(project.id, s.id);
    return loop;
  }
  const at = ctx.now().toISOString();
  ctx.store.updateItem(item.id, (i) => ({
    ...i,
    attempts: nextRound,
    ciRevise: i.ciRevise ? { ...i.ciRevise, round: nextRound, unchangedHeadPromptedAt: at } : null,
    note: `Revise round ${nextRound}: head ${revise.headSha.slice(0, 7)} unchanged (no fix or unrelated-CI report)`,
    nudges: {
      ...i.nudges,
      [`fix_${nextRound}`]: at,
      ...(i.reviewerSessionId ? { rereview_pending: at } : {}),
    },
  }));
  return loop;
}
