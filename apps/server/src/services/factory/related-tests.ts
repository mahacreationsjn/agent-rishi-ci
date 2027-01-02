import {
  CHECK_DEFAULT_TIMEOUT_SEC,
  CHECK_MAX_TIMEOUT_SEC,
  type FactoryItem,
  type FactoryTuning,
  type MergeCheckState,
  type Project,
  RELATED_TESTS_DISCOVER_TIMEOUT_MS,
  type RelatedTestRunnerId,
  type Session,
} from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { seenDiff } from "./approval";
import { notAt, withSessionCheckLock } from "./audit";
import { docsOnly } from "./checks";
import type { FactoryContext } from "./context";
import type { FactoryPr } from "./github-port";
import { changedPaths } from "./policy";
import { trackedHead, UPDATE, worktreeSettled } from "./rebase";
import {
  ANSI,
  fileWord,
  formatRelatedTestsPromptBlock,
  isRelatedEnvFailure,
  parseFailingTests,
  repoHasCi,
  shortText,
} from "./related-tests-parse";
import { isFactorySession } from "./starter";

export { formatRelatedTestsPromptBlock, isRelatedEnvFailure, parseFailingTests, repoHasCi };

/**
 * Server-driven related tests (§10.1): finds test files depending on `changedPaths(pr)` via the
 * project's test runner (Vitest or Jest) in the builder's settled worktree on the exact PR head.
 */

export interface RelatedTestsCheck {
  state: MergeCheckState;
  detail: string | null;
  testFiles?: string[];
  failingTests?: string[];
  envError?: boolean;
}

interface StoredRelatedResult {
  runner: RelatedTestRunnerId | "unknown" | null;
  check: RelatedTestsCheck | null;
  testFiles: string[];
  failingTests: string[];
}

const OUTPUT_TAIL = 600;
const LABEL = "The related tests check";
const results = new Map<string, StoredRelatedResult>();
const running = new Set<string>();
const keyOf = (itemId: string, headSha: string | null) => `${itemId}:${headSha ?? ""}`;

export function clearRelatedTestsCache(): void {
  results.clear();
  running.clear();
}

export function relatedTestsInfo(
  item: Pick<FactoryItem, "id" | "nudges">,
  headSha: string | null = trackedHead(item),
): { testFiles: string[]; failingTests: string[]; envError: boolean } {
  const hit = results.get(keyOf(item.id, headSha));
  return {
    testFiles: hit?.testFiles ?? [],
    failingTests: hit?.failingTests ?? [],
    envError: hit?.check?.envError === true,
  };
}

function runTimeoutMs(project: Project): number {
  const maxMs = project.factoryLimits.operationalCaps?.builder?.maxExecutionMs;
  const ms = maxMs
    ? Math.min(CHECK_MAX_TIMEOUT_SEC * 1_000, maxMs)
    : CHECK_DEFAULT_TIMEOUT_SEC * 1_000;
  return Math.max(1_000, ms);
}

function carryOver(item: FactoryItem, pr: FactoryPr, key: string): void {
  const prev = trackedHead(item);
  if (!prev || prev === pr.headSha || !item.nudges[`${UPDATE}${prev}`]) return;
  const diff = seenDiff(item.nudges);
  if (!pr.diffKey || diff?.head !== prev || diff.key !== pr.diffKey) return;
  const was = results.get(keyOf(item.id, prev));
  if (was && !results.has(key)) results.set(key, was);
}

/** Kick off discovery asynchronously after `create_pull_request` for a factory builder. */
export function kickRelatedDiscovery(
  ctx: FactoryContext,
  sessionId: string,
  prNumber: number,
): void {
  const s = ctx.repo.find(sessionId)?.session;
  if (!s?.projectId || !isFactorySession(s) || !ctx.relatedTests) return;
  const item = ctx.store
    .items(s.projectId, ["building", "verifying"])
    .find((i) => i.builderSessionId === s.id);
  if (!item) return;
  const project = ctx.projects.get(s.projectId);
  const loop = ctx.store.loopOrNew(s.projectId, ctx.now());
  if (!loop.tuning.relatedTests) return;
  void ctx.github
    .prDetails(s.projectId, prNumber)
    .then((pr) => {
      if (pr.mergeable !== "conflicting") startRelatedTests(ctx, project, item, pr, loop.tuning, s);
    })
    .catch((e: unknown) =>
      ctx.log?.(`factory: related tests kick #${prNumber}: ${errorMessage(e)}`),
    );
}

/**
 * Evaluate or schedule related tests for `item` at `pr.headSha`.
 * Returns `null` when inactive (setting off, no port, or no supported runner detected).
 */
export async function relatedTestsOf(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
  pr: FactoryPr,
  tuning: FactoryTuning,
  builder: Session | undefined,
): Promise<RelatedTestsCheck | null> {
  if (!tuning.relatedTests || !ctx.relatedTests) return null;
  if (item.source === "revert")
    return { state: "skipped", detail: "A revert: its own CI run verifies it" };
  if (docsOnly(pr)) return { state: "skipped", detail: "Docs-only change" };
  const changed = changedPaths(pr);
  if (changed.length === 0) return { state: "pass", detail: "No changed files" };
  const key = keyOf(item.id, pr.headSha);
  carryOver(item, pr, key);
  const cached = results.get(key);
  if (cached) {
    if (cached.runner === null || !cached.check) return null;
    return { ...cached.check, testFiles: cached.testFiles, failingTests: cached.failingTests };
  }
  if (!builder?.worktreePath) {
    return (await repoHasCi(ctx, project, pr, tuning))
      ? { state: "skipped", detail: "No builder worktree: left to CI" }
      : null;
  }
  if (!running.has(key) && worktreeSettled(builder) && pr.mergeable !== "conflicting") {
    startRelatedTests(ctx, project, item, pr, tuning, builder, changed, key);
  }
  return { state: "pending", detail: "Finding related tests…" };
}

export function startRelatedTests(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
  pr: FactoryPr,
  tuning: FactoryTuning,
  builder: Session,
  changed: string[] = changedPaths(pr),
  key = keyOf(item.id, pr.headSha),
): void {
  const port = ctx.relatedTests;
  if (!port || !tuning.relatedTests || running.has(key)) return;
  running.add(key);
  const turns = ctx.repo.turnCount(builder.id);
  const headSha = pr.headSha;
  const save = (entry: StoredRelatedResult) => results.set(key, entry);
  void withSessionCheckLock(builder.id, async () => {
    const stale = () => ctx.repo.turnCount(builder.id) !== turns;
    const hasCi = await repoHasCi(ctx, project, pr, tuning);
    // What says nothing about the change is left to CI, where there is one, not to a revise round.
    const unjudged = (detail: string): RelatedTestsCheck =>
      hasCi ? { state: "skipped", detail: `${detail}: left to CI` } : { state: "fail", detail };
    const before = await notAt(ctx, builder, headSha, LABEL);
    if (before) {
      if (!stale())
        save({
          runner: "unknown",
          check: unjudged(before.detail),
          testFiles: [],
          failingTests: [],
        });
      return;
    }
    let d: Awaited<ReturnType<typeof port.discover>>;
    try {
      d = await port.discover(builder, changed, RELATED_TESTS_DISCOVER_TIMEOUT_MS);
    } catch (error) {
      const msg = errorMessage(error);
      if (stale()) return;
      if (hasCi && isRelatedEnvFailure(msg)) {
        save({
          runner: "unknown",
          check: {
            state: "skipped",
            detail: `Could not find related tests (${shortText(msg)}): left to CI`,
            envError: true,
          },
          testFiles: [],
          failingTests: [],
        });
        return;
      }
      ctx.log?.(`factory: related tests discover in ${builder.id}: ${msg}`);
      return;
    }
    if (stale() || d.cancelled) return;
    if (d.runner === null) {
      save({ runner: null, check: null, testFiles: [], failingTests: [] });
      return;
    }
    const runner = d.runner;
    if (d.timedOut) {
      const detail = hasCi
        ? "Finding related tests took longer than 2 minutes: left to CI"
        : "Finding related tests timed out after 2 minutes";
      save({
        runner,
        check: { state: hasCi ? "skipped" : "fail", detail },
        testFiles: [],
        failingTests: [],
      });
      return;
    }
    if (d.error) {
      const reason = shortText(d.error);
      const envError = isRelatedEnvFailure(d.error);
      const detail = hasCi
        ? `Could not find related tests (${reason}): left to CI`
        : `Could not find related tests: ${reason}`;
      save({
        runner,
        check: {
          state: hasCi ? "skipped" : "fail",
          detail,
          ...(envError ? { envError: true } : {}),
        },
        testFiles: [],
        failingTests: [],
      });
      return;
    }
    if (d.total === 0) {
      const after = await notAt(ctx, builder, headSha, LABEL);
      if (!stale())
        save({
          runner,
          check: after
            ? unjudged(after.detail)
            : { state: "pass", detail: "No related test files" },
          testFiles: [],
          failingTests: [],
        });
      return;
    }
    if ((d.total > tuning.relatedTestsLimit || d.truncated) && hasCi) {
      save({
        runner,
        check: { state: "skipped", detail: `${fileWord(d.total)}: left to CI` },
        testFiles: d.files,
        failingTests: [],
      });
      return;
    }
    const preRun = await notAt(ctx, builder, headSha, LABEL);
    if (preRun) {
      if (!stale())
        save({
          runner,
          check: unjudged(preRun.detail),
          testFiles: d.files,
          failingTests: [],
        });
      return;
    }
    const run = await port.run(builder, runner, d.files, runTimeoutMs(project));
    if (stale() || run.cancelled) return;
    const after = await notAt(ctx, builder, headSha, LABEL);
    if (after) {
      save({
        runner,
        check: unjudged(after.detail),
        testFiles: d.files,
        failingTests: [],
      });
      return;
    }
    if (run.timedOut) {
      save({
        runner,
        check: unjudged(`${fileWord(d.files.length)} timed out`),
        testFiles: d.files,
        failingTests: [],
      });
      return;
    }
    if (run.exitCode === 0) {
      save({
        runner,
        check: { state: "pass", detail: `${fileWord(d.files.length)} passed` },
        testFiles: d.files,
        failingTests: [],
      });
      return;
    }
    const output = (run.output ?? "").replace(ANSI, "").trim();
    const failingTests = parseFailingTests(runner, output);
    // Tests that ran and failed are the answer, whatever else their output mentions.
    const envError = failingTests.length === 0 && isRelatedEnvFailure(output);
    const tail = output.slice(-OUTPUT_TAIL);
    if (envError && hasCi) {
      save({
        runner,
        check: {
          state: "skipped",
          detail: `Related tests hit an environment error (${shortText(tail, 200)}): left to CI`,
          envError: true,
        },
        testFiles: d.files,
        failingTests: [],
      });
      return;
    }
    if (hasCi) {
      const main = await ctx.mainCi.view(ctx.github, project.id).catch(() => null);
      // Maybe the default branch's failure. CI judges the head made once that is repaired: a
      // result that waits here would be carried over to it and never end.
      if (main?.state === "red") {
        save({
          runner,
          check: unjudged("Related tests failed while the default branch's CI is red"),
          testFiles: d.files,
          failingTests,
        });
        return;
      }
    }
    const names = failingTests.length > 0 ? `: ${failingTests.join(", ")}` : "";
    save({
      runner,
      check: {
        state: "fail",
        detail: `${fileWord(d.files.length)} failed${names}${tail ? ` — ${tail}` : ""}`,
        ...(envError ? { envError: true } : {}),
      },
      testFiles: d.files,
      failingTests,
    });
  })
    .catch((e: unknown) => ctx.log?.(`factory: related tests in ${builder.id}: ${errorMessage(e)}`))
    .finally(() => running.delete(key));
}
