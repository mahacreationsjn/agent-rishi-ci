import type { FactoryItem, FactoryTuning, ProjectCheck, Session } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { seenDiff } from "./approval";
import type { FactoryContext } from "./context";
import type { FactoryPr } from "./github-port";
import { trackedHead, UPDATE, worktreeSettled } from "./rebase";

/**
 * The audit of a head commit (§10.1 `security`): the audit command, then the project's own checks
 * when the project wants them ("Run the project's checks"), both in the builder's worktree.
 */

export interface AuditResult {
  ok: boolean;
  detail: string;
}

const AUDIT_TIMEOUT_SEC = 5 * 60;

/** The end of a failing check's output, for the builder it goes back to. */
const OUTPUT_TAIL = 600;

/** Results per item and head commit (run again after a restart, which is fine). */
const results = new Map<string, AuditResult>();
/** Project checks running now, per item and head: they take minutes, so no tick waits for them. */
const running = new Set<string>();
/**
 * Serializes runner check commands per builder session so `audit.ts` and `related-tests.ts`
 * never collide with `check_running`.
 */
const sessionLocks = new Map<string, Promise<void>>();

/** Run `fn` after any in-flight check command for `sessionId` finishes. */
export async function withSessionCheckLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = sessionLocks.get(sessionId) ?? Promise.resolve();
  let release = () => {};
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  sessionLocks.set(
    sessionId,
    prev.catch(() => undefined).then(() => next),
  );
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (sessionLocks.get(sessionId) === next) sessionLocks.delete(sessionId);
  }
}

const keyOf = (item: FactoryItem, headSha: string | null) => `${item.id}:${headSha ?? ""}`;

/** The checks a merge needs: those frozen on the builder's session, never its worktree's file. */
function checksFor(tuning: FactoryTuning, builder: Session | undefined): ProjectCheck[] {
  return tuning.projectChecks ? (builder?.checks?.commands ?? []) : [];
}

/**
 * Whether the item's merge needs an audit, and its result for the PR's head: null while it
 * hasn't run. It runs in the builder's settled worktree: not once cleanup removed it, not while
 * the builder is mid-turn, and not on a head a rebase is about to replace. Until then it is
 * pending (still required before a merge), never skipped. Without a worktree at all it can't run:
 * then a person decides (`noWorktree`).
 */
export async function auditOf(
  ctx: FactoryContext,
  item: FactoryItem,
  pr: FactoryPr,
  tuning: FactoryTuning,
  builder: Session | undefined,
): Promise<{ configured: boolean; result: AuditResult | null; noWorktree?: boolean }> {
  const wanted = Boolean(tuning.auditCommand || tuning.projectChecks);
  if (!builder?.worktreePath) {
    // A revert puts back code that was audited. Anything else needs its audit, and can't have it.
    const needed = wanted && item.source !== "revert";
    return { configured: needed, result: null, noWorktree: needed };
  }
  // Like the project's checks, the audit runs what the builder wrote: by the runner, in the
  // project's sandbox.
  const command = tuning.auditCommand;
  const audit = command ? [{ command, timeoutSec: AUDIT_TIMEOUT_SEC }] : [];
  const checks = [...audit, ...checksFor(tuning, builder)];
  if (checks.length === 0) return { configured: false, result: null };
  const key = keyOf(item, pr.headSha);
  carryOver(item, pr, key);
  const due = !results.has(key) && !running.has(key);
  if (due && worktreeSettled(builder) && pr.mergeable !== "conflicting") {
    startChecks(ctx, key, builder, checks, pr.headSha, command ?? null);
  }
  return { configured: true, result: results.get(key) ?? null };
}

/** Run the checks one by one in the background; a later tick finds the result. */
function startChecks(
  ctx: FactoryContext,
  key: string,
  builder: Session,
  checks: ProjectCheck[],
  headSha: string | null,
  audit: string | null,
): void {
  running.add(key);
  const turns = ctx.repo.turnCount(builder.id);
  void withSessionCheckLock(builder.id, async () => {
    const other = await notAt(ctx, builder, headSha);
    const result = other ?? (await runChecks(ctx, builder, checks, audit));
    // The builder worked on while they ran: they say nothing about this head.
    if (!result || ctx.repo.turnCount(builder.id) !== turns) return;
    // Nor do they when something else moved the worktree meanwhile.
    results.set(key, (await notAt(ctx, builder, headSha)) ?? result);
  })
    .catch((error: unknown) => {
      // The runner went away or is busy with another check: the next tick tries again.
      ctx.log?.(`factory: project checks in ${builder.id}: ${errorMessage(error)}`);
    })
    .finally(() => running.delete(key));
}

/**
 * Why what is in the builder's worktree isn't the pull request's head, or null when it is exactly
 * that: checks of other files would be credited to the commit that merges. Throws when the runner
 * can't say.
 */
export async function notAt(
  ctx: FactoryContext,
  builder: Session,
  headSha: string | null,
  label = "The audit",
): Promise<AuditResult | null> {
  const at = await ctx.worktreeAt(builder);
  if (!at.head) throw new Error("the runner didn't say which commit the worktree is at");
  const head = (sha: string | null) => sha?.slice(0, 7) ?? "unknown";
  if (at.head !== headSha) {
    const detail = `${label} runs in your worktree, which is at ${head(at.head)}, not at the pull request's head ${head(headSha)}: check that commit out on your branch`;
    return { ok: false, detail };
  }
  if (at.changed.length === 0) return null;
  const files = at.changed.slice(0, 5).join(", ");
  const more = at.changed.length > 5 ? ` and ${at.changed.length - 5} more` : "";
  const detail = `${label} runs in your worktree, which has changes that aren't in the pull request (${files}${more}): commit or remove them`;
  return { ok: false, detail };
}

/** The first failure decides; null when a check was cancelled, so nothing is known. */
async function runChecks(
  ctx: FactoryContext,
  builder: Session,
  checks: ProjectCheck[],
  audit: string | null,
): Promise<AuditResult | null> {
  for (const check of checks) {
    const r = await ctx.runCheck(builder, check);
    if (r.status === "cancelled") return null;
    if (r.status === "passed") continue;
    const how = r.status === "timed_out" ? "timed out" : `failed (exit ${r.exitCode ?? "?"})`;
    const output = (r.output ?? "").trim().slice(-OUTPUT_TAIL);
    return { ok: false, detail: `\`${check.command}\` ${how}${output ? `: ${output}` : ""}` };
  }
  const own = checks.length - (audit ? 1 : 0);
  return {
    ok: true,
    detail: [
      ...(audit ? [`\`${audit}\` passed`] : []),
      ...(own > 0 ? [`${own} project ${own === 1 ? "check" : "checks"} passed`] : []),
    ].join("; "),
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
