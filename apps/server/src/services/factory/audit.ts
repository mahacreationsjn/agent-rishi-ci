import type { FactoryItem, FactoryTuning, ProjectCheck, Session } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { seenDiff } from "./approval";
import type { FactoryContext } from "./context";
import type { FactoryPr } from "./github-port";
import { runAudit } from "./outcomes";
import { trackedHead, UPDATE, worktreeSettled } from "./rebase";

/**
 * The audit of a head commit (§10.1 `security`): the audit command, then the project's own checks
 * when the project wants them ("Run the project's checks"), both in the builder's worktree.
 */

export interface AuditResult {
  ok: boolean;
  detail: string;
}

/** The end of a failing check's output, for the builder it goes back to. */
const OUTPUT_TAIL = 600;

/** Results per item and head commit (run again after a restart, which is fine). */
const results = new Map<string, AuditResult>();
/** Project checks running now, per item and head: they take minutes, so no tick waits for them. */
const running = new Set<string>();

const keyOf = (item: FactoryItem, headSha: string | null) => `${item.id}:${headSha ?? ""}`;

/** The checks a merge needs: those frozen on the builder's session, never its worktree's file. */
function checksFor(tuning: FactoryTuning, builder: Session | undefined): ProjectCheck[] {
  return tuning.projectChecks ? (builder?.checks?.commands ?? []) : [];
}

/**
 * Whether the item's merge needs an audit, and its result for the PR's head: null while it
 * hasn't run. It runs in the builder's settled worktree: not once cleanup removed it, not while
 * the builder is mid-turn, and not on a head a rebase is about to replace. Until then it is
 * pending (still required before a merge), never skipped.
 */
export async function auditOf(
  ctx: FactoryContext,
  item: FactoryItem,
  pr: FactoryPr,
  tuning: FactoryTuning,
  builder: Session | undefined,
): Promise<{ configured: boolean; result: AuditResult | null }> {
  const checks = checksFor(tuning, builder);
  const worktree = builder?.worktreePath;
  if (!builder || !worktree || (!tuning.auditCommand && checks.length === 0)) {
    return { configured: false, result: null };
  }
  const key = keyOf(item, pr.headSha);
  carryOver(item, pr, key);
  const due = !results.has(key) && !running.has(key);
  if (due && worktreeSettled(builder) && pr.mergeable !== "conflicting") {
    const audit = tuning.auditCommand
      ? await runAudit(ctx, tuning.auditCommand, worktree)
      : { ok: true, detail: "" };
    if (!audit.ok || checks.length === 0) results.set(key, audit);
    else startChecks(ctx, key, builder, checks, audit.detail);
  }
  return { configured: true, result: results.get(key) ?? null };
}

/** Run the checks one by one in the background; a later tick finds the result. */
function startChecks(
  ctx: FactoryContext,
  key: string,
  builder: Session,
  checks: ProjectCheck[],
  audit: string,
): void {
  running.add(key);
  const turns = ctx.repo.turnCount(builder.id);
  void runChecks(ctx, builder, checks)
    .then((result) => {
      // The builder worked on while they ran: they say nothing about this head.
      if (!result || ctx.repo.turnCount(builder.id) !== turns) return;
      const detail = [audit, result.detail].filter(Boolean).join("; ");
      results.set(key, { ok: result.ok, detail: result.ok ? detail : result.detail });
    })
    .catch((error: unknown) => {
      // The runner went away or is busy with another check: the next tick tries again.
      ctx.log?.(`factory: project checks in ${builder.id}: ${errorMessage(error)}`);
    })
    .finally(() => running.delete(key));
}

/** The first failure decides; null when a check was cancelled, so nothing is known. */
async function runChecks(
  ctx: FactoryContext,
  builder: Session,
  checks: ProjectCheck[],
): Promise<AuditResult | null> {
  for (const check of checks) {
    const r = await ctx.runCheck(builder, check);
    if (r.status === "cancelled") return null;
    if (r.status === "passed") continue;
    const how = r.status === "timed_out" ? "timed out" : `failed (exit ${r.exitCode ?? "?"})`;
    const output = (r.output ?? "").trim().slice(-OUTPUT_TAIL);
    return { ok: false, detail: `\`${check.command}\` ${how}${output ? `: ${output}` : ""}` };
  }
  return {
    ok: true,
    detail: `${checks.length} project ${checks.length === 1 ? "check" : "checks"} passed`,
  };
}

/**
 * A head the merge queue made with GitHub's update-branch only merged the default branch in:
 * the result of the head before it still holds (it ran in the builder's worktree).
 */
function carryOver(item: FactoryItem, pr: FactoryPr, key: string): void {
  const prev = trackedHead(item);
  if (!prev || prev === pr.headSha || !item.nudges[`${UPDATE}${prev}`]) return;
  // Only for the same change: the update mark says what was asked, not what was pushed.
  const diff = seenDiff(item.nudges);
  if (!pr.diffKey || diff?.head !== prev || diff.key !== pr.diffKey) return;
  const was = results.get(keyOf(item, prev));
  if (was && !results.has(key)) results.set(key, was);
}
