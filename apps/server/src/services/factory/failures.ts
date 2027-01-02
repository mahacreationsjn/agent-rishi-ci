import type { FactoryItem, FactoryLoop, Project } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { failedChecks, notAuthorFixable } from "./checks";
import { DID_NOT_FAIL } from "./ci-logs";
import { type FactoryContext, factoryNotice } from "./context";
import type { CiFailureInfo } from "./github-port-types";
import { stopBeforeAgentTurn } from "./item-budget";
import { readyInboxId } from "./merge";
import { failItem, markStuck } from "./outcomes";
import { prGone } from "./pr-gone";
import { fixPrompt, tooLargePrompt } from "./prompts";
import { MERGE_QUEUED } from "./queue";
import { repairSlot, trackedHead } from "./rebase";
import { formatRelatedTestsPromptBlock, relatedTestsInfo } from "./related-tests";
import { reviseRoundsAllowed } from "./rereview";
import { revertBlocked } from "./revert-blocked";
import { reviseCommentsBlock } from "./review-comments";
import { compactCiFailures, summarizeCiFailures } from "./unrelated-ci";

/**
 * Failed merge checks (§10.1, Review and revise): a revise round when one is allowed, the
 * PM's call when the work is too large, otherwise the item fails. CI that never started is no
 * code problem: it is stuck when CI can never run on the repository, and an infrastructure
 * failure (recovered by itself) otherwise.
 */

/** Fail the review check with `reason`, then handle it like any failed check. */
export function failReview(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
  reason: string,
): Promise<FactoryLoop> {
  const at = ctx.now().toISOString();
  const current = ctx.store.updateItem(item.id, (i) => ({
    ...i,
    checks: i.checks.map((c) =>
      c.name === "review" ? { ...c, state: "fail" as const, detail: reason, at } : c,
    ),
  }));
  return handleFailure(ctx, project, loop, current);
}

/** Most times the factory asks for a new run after a cancelled/startup-failure/error check. */
export const MAX_CI_RERUNS = 2;

const CI_RERUN = "ci_rerun_";

/** How many times the factory already requested a new CI run for a non-failure check. */
export function ciReruns(item: Pick<FactoryItem, "nudges">): number {
  let n = 0;
  while (item.nudges[`${CI_RERUN}${n + 1}`]) n++;
  return n;
}

/**
 * Failed checks: a revise round if allowed, otherwise the item fails (and may pause). A builder
 * session that died is resumed by the revise message; only one a person stopped ends it.
 */
export async function handleFailure(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
  /** The base branch, when the PR also has merge conflicts with it. */
  conflictsWith: string | null = null,
  /** Structured CI failure details (job, failing tests, redacted log excerpts). */
  ciFailures: readonly CiFailureInfo[] = [],
  /** Head commit SHA being judged, when known. */
  headSha: string | null = null,
  /** Failed check names from the PR (used when log details are absent). */
  failedCiNames: readonly string[] = [],
): Promise<FactoryLoop> {
  // A PR that merged or closed since the step read it needs no revise round, and isn't failed.
  if (prGone(ctx, item)) return loop;
  const failed = failedChecks(item.checks).filter((c) => !c.escalate);
  const escalations = item.checks.filter((c) => c.escalate);
  if (failed.length === 0) return loop;
  // CI red on a revert too: the default branch can't be fixed by merging it (`revert-blocked.ts`).
  const ciRed = failed.find((c) => c.name === "ci" && !notAuthorFixable(c));
  if (item.source === "revert" && ciRed) {
    const names = ciRed.detail?.replace(/^CI failed: /, "") ?? "";
    return revertBlocked(ctx, project, loop, item, `CI failed on the revert too (${names})`);
  }
  // A revise round can't make work smaller without cutting scope: the PM splits or allows it.
  if (failed.some((c) => c.name === "size")) return tooLarge(ctx, project, loop, item);
  const relatedInfo = relatedTestsInfo(item);
  // A related-tests failure caused only by the local environment (no CI) isn't the PR's fault.
  const onlyRelatedEnv =
    failed.length > 0 &&
    relatedInfo.envError &&
    failed.every((c) => c.name === "related_tests" || notAuthorFixable(c));
  if (onlyRelatedEnv) {
    const detail = failed.find((c) => c.name === "related_tests")?.detail ?? "environment error";
    return failItem(ctx, loop, item, `related_tests: ${detail}`, { kind: "infrastructure" });
  }
  const builder = item.builderSessionId ? ctx.repo.find(item.builderSessionId)?.session : undefined;
  const fixable =
    failed.some((c) => !notAuthorFixable(c)) &&
    // An automatic re-review of a stopped PR brings one more round (`rereview.ts`).
    item.attempts < reviseRoundsAllowed(item, loop.tuning.maxFixAttempts) &&
    builder !== undefined &&
    builder.status !== "stopped" &&
    item.review?.verdict !== "reject";
  if (fixable && builder) {
    // A revise round is an agent turn: an item over its spend cap stops before it.
    const stopped = await stopBeforeAgentTurn(ctx, project, loop, item);
    if (stopped) return stopped;
    // The round wakes a builder between turns: it waits for a free agent, after the reviews
    // (`slots.ts`), staying in verification with its failed checks until then.
    if (!repairSlot(ctx, project, item, builder)) {
      const names = failed.map((c) => c.name).join(", ");
      const waiting = `Revise round ${item.attempts + 1} (${names}): waiting for a free agent`;
      ctx.store.updateItem(
        item.id,
        (i) => {
          const { ready: _ready, [MERGE_QUEUED]: _queued, ...nudges } = i.nudges;
          return { ...i, note: waiting, nudges };
        },
        { touch: false },
      );
      return loop;
    }
    const sha = headSha ?? trackedHead(item) ?? "";
    const existingRerun = sha ? item.unrelatedCiReruns?.[sha] : undefined;
    const ciOnly = Boolean(ciRed) && failed.every((c) => c.name === "ci");
    const canReportUnrelated = Boolean(ciOnly && sha && !existingRerun);
    const previousUnrelatedFailure =
      existingRerun?.status === "failed_again"
        ? {
            firstFailureSummary: existingRerun.firstFailureSummary,
            failingTest: existingRerun.failingTest,
            localCheck: existingRerun.localCheck,
            reason: existingRerun.reason,
          }
        : null;
    const refusedReason =
      existingRerun?.status === "refused"
        ? (existingRerun.refusedReason ?? "request refused")
        : null;
    const relatedBlock = failed.some((c) => c.name === "related_tests")
      ? formatRelatedTestsPromptBlock(relatedInfo)
      : "";
    const result = await ctx.sessions.message(
      builder.id,
      fixPrompt(item, failed, conflictsWith, ciFailures, await reviseCommentsBlock(ctx, item), {
        canReportUnrelated,
        previousUnrelatedFailure,
        refusedReason,
        relatedTestsBlock: relatedBlock,
      }),
      `${item.id}:fix:${item.attempts + 1}`,
    );
    if (result.heldBy?.length || result.awaitingFactoryAdmission) {
      ctx.slots.releaseWake(project.id, builder.id);
      return loop;
    }
    const at = ctx.now().toISOString();
    const ciSummary = ciRed ? summarizeCiFailures(failedCiNames, ciFailures) : "";
    const compact = ciRed ? compactCiFailures(ciFailures) : [];
    const noteSuffix = refusedReason ? ` (rerun refused: ${refusedReason})` : "";
    ctx.store.updateItem(item.id, (i) => {
      const { ready: _ready, [MERGE_QUEUED]: _queued, ...nudges } = i.nudges;
      const nextRound = i.attempts + 1;
      const ciRevise =
        ciRed && sha
          ? {
              headSha: sha,
              round: nextRound,
              ciOnly,
              failureSummary: ciSummary,
              failures: compact,
              priorReview: ciOnly && i.review?.verdict === "approve" ? i.review : null,
              startedAt: at,
              unchangedHeadPromptedAt: null,
            }
          : null;
      return {
        ...i,
        stage: "building",
        attempts: nextRound,
        review: null,
        ciRevise,
        note: `Revise round ${nextRound}: ${failed.map((c) => c.name).join(", ")}${noteSuffix}`,
        nudges: {
          ...nudges,
          [`fix_${nextRound}`]: at,
          ...(i.reviewerSessionId ? { rereview_pending: at } : {}),
        },
      };
    });
    return loop;
  }
  if (failed.length > 0 && failed.every(notAuthorFixable)) return ciNeverStarted(ctx, loop, item);
  const failedReason = failed.map((c) => `${c.name}: ${c.detail ?? "failed"}`).join("; ");
  const protectedNote =
    escalations.length > 0
      ? ` (also ${escalations.map((c) => c.detail ?? c.name).join("; ")}, so a person would merge it once fixed)`
      : "";
  const reason = failedReason ? `${failedReason}${protectedNote}` : "Merge checks failed";
  if (item.source === "revert") {
    const why = `its merge checks failed (${reason})`;
    return revertBlocked(ctx, project, loop, item, why);
  }
  const openReady = ctx.inbox.find(readyInboxId(item.id));
  if (openReady?.status === "open") {
    ctx.inbox.close(openReady, "resolved", { note: "Checks failed; needs help instead of merge" });
  }
  const next = failItem(ctx, loop, item, reason);
  if (item.pr) {
    const extra =
      escalations.length > 0
        ? `\n\nThis PR also requires a person to merge once fixed (${escalations.map((c) => c.detail ?? c.name).join("; ")}).`
        : "";
    await ctx.github
      .comment(
        project.id,
        item.pr.number,
        `The Agent Rishi factory's checks failed, so this PR is left for a human:\n\n${failed.map((c) => `- **${c.name}**: ${c.detail ?? "failed"}`).join("\n")}${extra}\n\nThe factory keeps it free of merge conflicts until it is merged or closed.`,
      )
      .catch((error: unknown) => ctx.log?.(`factory: comment: ${errorMessage(error)}`));
  }
  return next;
}

/**
 * CI never started on the PR's head. With GitHub Actions off (or no active workflow) it never
 * will: the item is stuck and goes to the user. Otherwise it was a hiccup on GitHub's side: an
 * infrastructure failure the loop recovers by itself, starting CI again.
 */
async function ciNeverStarted(
  ctx: FactoryContext,
  loop: FactoryLoop,
  item: FactoryItem,
): Promise<FactoryLoop> {
  const detail = item.checks.find((c) => c.name === "ci")?.detail ?? "CI never started";
  if (detail.startsWith(DID_NOT_FAIL)) {
    const count = ciReruns(item);
    if (count >= MAX_CI_RERUNS) {
      return markStuck(
        ctx,
        loop,
        item,
        `CI did not finish cleanly after ${MAX_CI_RERUNS} new run requests (${detail})`,
        "Look at the linked run(s) to see why CI was cancelled, errored, or timed out before starting, then re-run CI or retry the item.",
      );
    }
    const at = ctx.now().toISOString();
    const updated = ctx.store.updateItem(item.id, (i) => ({
      ...i,
      nudges: { ...i.nudges, [`${CI_RERUN}${count + 1}`]: at },
    }));
    return failItem(ctx, loop, updated, `ci: ${detail}`, { kind: "infrastructure" });
  }
  const actions = await ctx.github.actionsAvailable(item.projectId).catch(() => null);
  if (actions === false) {
    return markStuck(
      ctx,
      loop,
      item,
      `CI can never run on this repository: GitHub Actions are turned off, or no workflow is active (${detail})`,
      'Turn GitHub Actions (or the workflow) on and retry the item, or turn off "Require CI" in the factory settings.',
    );
  }
  return failItem(ctx, loop, item, `ci: ${detail}`, { kind: "infrastructure" });
}

/**
 * The size check failed. That isn't a quality failure, so it doesn't count towards pausing
 * the loop, and no revise round runs. The PM is woken to split the work into smaller issues
 * or, when it can't be split, to allow it with `factory_allow_large_change`. The PR stays open.
 */
async function tooLarge(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
): Promise<FactoryLoop> {
  const failed = failedChecks(item.checks).filter((c) => !c.escalate);
  const size = failed.find((c) => c.name === "size");
  const reason = failed.map((c) => `${c.name}: ${c.detail ?? "failed"}`).join("; ");
  const next = failItem(ctx, loop, item, reason, { countsAsFailure: false, notify: false });
  factoryNotice(ctx, {
    id: `factory.too-large:${item.id}:${item.pr?.number ?? ""}`,
    projectId: item.projectId,
    target: "pm",
    event: "failed",
    title: `Too large for the factory: ${item.title}`,
    text: tooLargePrompt(item, size?.detail ?? "over the size limit", failed),
    itemIds: [item.id],
  });
  if (item.pr) {
    await ctx.github
      .comment(
        project.id,
        item.pr.number,
        `This PR is larger than the Agent Rishi factory's size limit (${size?.detail ?? "over the limit"}). The project manager will split the work into smaller issues or allow it as one change.`,
      )
      .catch((error: unknown) => ctx.log?.(`factory: comment: ${errorMessage(error)}`));
  }
  return next;
}
