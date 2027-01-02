import {
  analyzeTestIntegrity,
  type FactoryLimits,
  type FactoryTuning,
  type Investigation,
  type MergeCheck,
  type MergeCheckName,
  type MergeCheckState,
  type ProtectedAreas,
  type ReviewVerdict,
  type WorkType,
} from "@agent-rishi/contracts";
import { DID_NOT_FAIL, evaluateCiCheck, NEVER_STARTED } from "./ci-logs";
import type { FactoryPr } from "./github-port";
import {
  changedPaths,
  isDocFile,
  isNonCodeFile,
  isTestFile,
  isUiFile,
  protectedHits,
} from "./policy";
import { type RecheckCause, recheckWhy } from "./recheck";
import { evaluatePrScopeDeviation } from "./scope-check";
import { changeSize, overSizeLimit, sizeLimitText } from "./size";

/** Everything the merge checks look at for one pull request. */
export interface CheckInputs {
  pr: FactoryPr;
  issueTitle: string | null;
  review: ReviewVerdict | null;
  /**
   * The head commit the review covers (`approval.ts`): an approval passes only while it is the
   * PR's head. Null when unknown.
   */
  approvedHead: string | null;
  /**
   * The PR's head moved after the reviewer approved: an agent resolved merge conflicts, or new
   * commits came. The approval waits for the reviewer's re-check of what changed; null when no
   * re-check is owed.
   */
  recheck?: RecheckCause | null;
  /** Provider of the reviewer, for the pending message. */
  reviewer: string | null;
  /** The item's pipeline; a docs change that touches no code needs no agent review. */
  type: WorkType | null;
  /** Screenshots attached; null when not looked up (no UI files). */
  evidence: boolean | null;
  /** Test output attached with `attach_evidence`; null when not looked up. */
  testOutput: boolean | null;
  /** Result of the audit command and project checks (`audit.ts`); null while not run. */
  audit: { ok: boolean; detail: string } | null;
  auditConfigured: boolean;
  /** One is wanted, and there is no worktree to run it in. */
  auditImpossible?: boolean;
  /** The related tests check (`related-tests.ts`); null when off or without a supported runner. */
  relatedTests?: { state: MergeCheckState; detail: string | null } | null;
  /**
   * True once CI had its time to start on this head commit (measured from when the factory
   * first saw the head); before that "no checks" counts as not reported yet.
   */
  ciTimedOut: boolean;
  /** True while a kick request (for CI that never started or was cancelled) is still pending. */
  ciPendingKick?: boolean;
  /** True while an unrelated-CI rerun is in flight (keeps `ci` pending, never passes it). */
  ciRerunPending?: boolean;
  /**
   * The PR's red CI fails only checks that fail on the default branch too (`inherited-ci.ts`):
   * the `ci` check waits with this detail instead of failing. Absent or null: judged as usual.
   */
  ciInherited?: string | null;
  limits: FactoryLimits;
  tuning: FactoryTuning;
  /** Why the PM let this item go over the size limit; null when it didn't. */
  largeChange: string | null;
  /**
   * An automatic revert of a factory merge (`revert.ts`): its own CI run is its test evidence,
   * it needs no screenshots (it restores what was reviewed with them) and its size isn't counted.
   */
  revert?: boolean;
  /** It is exactly the inverse of the merge: its tests are the ones that passed before it. */
  exactRevert?: boolean;
  /** Structured spec/investigation recorded for this work item, if any (for scope checks). */
  investigation?: Investigation | null;
  areas: ProtectedAreas;
  now: string;
  /** The branch factory pull requests merge into. */
  base: string;
}

/** Overall result: merge, wait, fix (or fail), or hand to a human. */
export type ChecksOutcome = "pass" | "pending" | "fail" | "escalate";

const ORDER: MergeCheckName[] = [
  "protected_paths",
  "size",
  "ci",
  "review",
  "tests",
  "test_results",
  "related_tests",
  "security",
  "ui_evidence",
];

/** A `## Test results` section in the PR description. */
const TEST_RESULTS_HEADING = /^#{1,6}\s*test results\b/im;

/** Whether the PR description reports test results. */
export function hasTestResults(body: string): boolean {
  return TEST_RESULTS_HEADING.test(body);
}

/** The `ci` check's detail while the PR has merge conflicts (the author is asked to rebase). */
export const CONFLICTS_DETAIL =
  "Merge conflicts with the base branch: GitHub runs no CI until they are resolved, so the author is rebasing";

/** The `review` check's detail while the reviewer re-checks a conflict resolution. */
export const RECHECK_DETAIL =
  "Rebased to resolve merge conflicts after the approval: the reviewer re-checks the resolution (git range-diff)";

/** The `review` check's detail while the approval covers an older head than the PR's. */
export function newCommitsDetail(approved: string | null, head: string | null): string {
  return `${recheckWhy("commits", approved, head)}: the approval covers only the head it reviewed, so the reviewer re-reviews what changed (git range-diff)`;
}

/** Why the `ci` check failed when no CI ever reported on the head commit. */
export function ciNeverStarted(headSha: string | null): string {
  const head = headSha ? headSha.slice(0, 7) : "the head commit";
  return `${NEVER_STARTED}${head}: is the workflow disabled, or are GitHub Actions turned off for the repository? Fix that and re-run CI, or turn off "Require CI" in the factory settings`;
}

/** A failed check the author can't fix in code: CI never started, or didn't fail (cancelled/error). */
export function notAuthorFixable(check: MergeCheck): boolean {
  const detail = check.detail ?? "";
  return (
    check.name === "ci" && (detail.startsWith(NEVER_STARTED) || detail.startsWith(DID_NOT_FAIL))
  );
}

/**
 * Code files of a change (not tests, docs, config or assets), for the tests checks only: a
 * change without code needs no tests or test results. Whether it is reviewed is `docsOnly`.
 */
export function codeFiles(files: readonly string[]): string[] {
  return files.filter((f) => !isTestFile(f) && !isNonCodeFile(f));
}

/**
 * Whether a PR is documentation only, so the docs pipeline may merge it without the
 * independent review: GitHub listed every file, and each one, old paths of renames included,
 * is documentation (`isDocFile`). A manifest, lock file, workflow, test or deleted file of any
 * other kind means it is reviewed like any other PR.
 */
export function docsOnly(pr: Pick<FactoryPr, "files" | "renamedFrom" | "changedFiles">): boolean {
  const all = changedPaths(pr);
  if (all.length === 0 || (pr.changedFiles ?? 0) > pr.files.length) return false;
  return all.every(isDocFile);
}

/** Why what a PR touches can't be told, so a person decides; null when it can. */
function unreadChange(i: CheckInputs): string | null {
  const { pr, base } = i;
  if (pr.baseBranch !== base)
    return `The pull request merges into ${pr.baseBranch}, not ${base}: change its base branch, or merge it yourself`;
  const total = pr.changedFiles ?? 0;
  if (total > pr.files.length)
    return `GitHub lists only ${pr.files.length} of its ${total} files, so what it touches can't be checked`;
  const [unclear] = i.areas.unclear ?? [];
  if (unclear)
    return `The vision protects "${unclear}", which names no path or topic to look for: put paths in backticks, or name a topic in a few words`;
  return null;
}

function list(items: string[], max = 5): string {
  return items.length > max
    ? `${items.slice(0, max).join(", ")} and ${items.length - max} more`
    : items.join(", ");
}

/**
 * Evaluate the merge checks (§10.1 step 4). Pure: the caller gathers the inputs (PR details,
 * the reviewer's verdict, evidence, audit) and records the result on the item.
 */
export function evaluateChecks(i: CheckInputs): { checks: MergeCheck[]; outcome: ChecksOutcome } {
  const out = new Map<MergeCheckName, MergeCheck>();
  const set = (
    name: MergeCheckName,
    state: MergeCheckState,
    detail: string | null,
    escalate = false,
  ) => out.set(name, { name, state, detail, escalate, at: i.now });
  const files = i.pr.files;

  // A rename or copy counts under its old path too: moving a file out of a protected folder
  // removes it there.
  const hits = protectedHits({
    files: [...new Set([...files, ...(i.pr.renamedFrom ?? [])])],
    text: [i.pr.title, i.pr.body, i.issueTitle ?? ""].join("\n"),
    limits: i.limits,
    areas: i.areas,
  });
  const scope = evaluatePrScopeDeviation({ investigation: i.investigation ?? null }, i.pr);
  const unread = unreadChange(i);
  if (unread) set("protected_paths", "fail", unread, true);
  else if (hits.paths.length > 0 || hits.topics.length > 0 || scope.hasDeviation) {
    const parts = [
      hits.paths.length ? `paths: ${list(hits.paths.map((h) => h.path))}` : "",
      hits.topics.length ? `topics: ${hits.topics.join(", ")}` : "",
      scope.outOfScopeHits.length ? `out-of-scope: ${list(scope.outOfScopeHits)}` : "",
      scope.dependencyManifestHits.length
        ? `undeclared dependencies: ${list(scope.dependencyManifestHits)}`
        : "",
    ].filter(Boolean);
    // Files that are always protected say why: Agent Rishi's own run on the user's machine or steer
    // the factory, and license files set the project's license terms.
    const always = hits.paths.flatMap((h) => (h.why ? [`${h.path} (${h.why})`] : []));
    const why = always.length ? `. These always need a person: ${list(always, 3)}` : "";
    const prefix =
      hits.paths.length > 0 || hits.topics.length > 0
        ? "Touches protected areas"
        : "Scope deviation detected";
    set("protected_paths", "fail", `${prefix} (${parts.join("; ")})${why}`, true);
  } else set("protected_paths", "pass", null);

  const size = changeSize(i.pr);
  const measured = `${size.lines.toLocaleString("en")} lines in ${size.files} files${size.uncounted ? ` (${size.uncounted} lockfiles or generated files not counted)` : ""}`;
  if (i.revert) set("size", "skipped", `A revert: not counted (${measured})`);
  else if (!overSizeLimit(size, i.tuning)) set("size", "pass", measured);
  else if (i.largeChange) set("size", "pass", `${measured}; allowed by the PM: ${i.largeChange}`);
  else set("size", "fail", `${measured}, over the limit of ${sizeLimitText(i.tuning)}`);

  const ciResult = evaluateCiCheck({
    pr: i.pr,
    conflictsDetail: CONFLICTS_DETAIL,
    requireCi: i.tuning.requireCi,
    ciTimedOut: i.ciTimedOut,
    ciPendingKick: i.ciPendingKick,
    ciRerunPending: i.ciRerunPending,
    ciInherited: i.ciInherited,
    neverStartedDetail: ciNeverStarted,
  });
  set("ci", ciResult.state, ciResult.detail);

  // Code and UI count under a rename's old path too: moving code into docs/ removes the code.
  const paths = changedPaths(i.pr);
  const code = codeFiles(paths);
  // The docs pipeline has no agent review (Implement docs change -> Merge), as long as the
  // change really is documentation only; config, manifests, lock files, workflows, tests and
  // code are reviewed like any other change.
  const reviewed = !(i.type === "docs" && docsOnly(i.pr));
  if (!reviewed)
    set("review", "skipped", "Docs-only change: the docs pipeline has no agent review");
  else if (!i.review)
    set("review", "pending", `Waiting for the review${i.reviewer ? ` (${i.reviewer})` : ""}`);
  else if (i.review.verdict === "approve" && i.recheck === "conflicts")
    set("review", "pending", RECHECK_DETAIL);
  // An approval covers one head: commits since then wait for the reviewer.
  else if (
    i.review.verdict === "approve" &&
    (i.recheck || !i.pr.headSha || i.approvedHead !== i.pr.headSha)
  )
    set("review", "pending", newCommitsDetail(i.approvedHead, i.pr.headSha));
  else if (i.review.verdict === "approve") set("review", "pass", i.review.summary);
  else set("review", "fail", `${i.review.verdict}: ${i.review.summary}`);

  const tests = files.filter(isTestFile);
  const integrity = analyzeTestIntegrity(i.pr.testPatches ?? [], i.review?.tests.note);
  if (i.exactRevert) set("tests", "pass", "An exact revert: the tests are as they were before");
  else if (i.pr.diffUnread && tests.length > 0)
    set(
      "tests",
      "pending",
      "GitHub didn't give the pull request's diff, so its tests weren't checked. Trying again",
    );
  else if (!integrity.clean)
    set("tests", i.revert && !i.review ? "pending" : "fail", integrity.summary);
  else if (code.length === 0) set("tests", "pass", "No code changed");
  else if (!i.review)
    set(
      "tests",
      "pending",
      tests.length
        ? `${tests.length} test files changed`
        : "No test files changed; waiting for the reviewer",
    );
  else if (!i.review.tests.adequate)
    set(
      "tests",
      "fail",
      `Reviewer: tests are not adequate${i.review.tests.note ? ` (${i.review.tests.note})` : ""}`,
    );
  else if (tests.length === 0 && !i.review.tests.notNeeded)
    set("tests", "fail", "Code changed but no test files were added or updated");
  else
    set(
      "tests",
      "pass",
      tests.length ? `${tests.length} test files changed` : "Reviewer: no tests needed",
    );

  const ci = out.get("ci")?.state;
  if (i.revert) {
    // The revert restores code CI passed before: its own CI run is the evidence.
    const evidence = "A revert: its own CI run is the test evidence";
    if (ci === "pass") set("test_results", "pass", evidence);
    else if (ci === "fail") set("test_results", "fail", `${evidence}, and it failed`);
    else if (ci === "skipped") set("test_results", "skipped", "A revert, and no CI is configured");
    else set("test_results", "pending", `${evidence}: waiting for it`);
  } else if (hasTestResults(i.pr.body))
    set("test_results", "pass", "Test results in the PR description");
  else if (i.testOutput === true) set("test_results", "pass", "Test output attached");
  else if (code.length === 0) set("test_results", "skipped", "No code changed");
  else if (i.testOutput === null) set("test_results", "pending", "Checking for test results");
  else
    set(
      "test_results",
      "fail",
      "No test results: add a `## Test results` section to the PR or attach the test output with attach_evidence",
    );

  if (i.relatedTests) {
    set("related_tests", i.relatedTests.state, i.relatedTests.detail);
  }

  const concerns = i.review?.security.concerns ?? [];
  if (i.auditImpossible)
    set(
      "security",
      "fail",
      "The audit can't run: the agent that wrote this is gone, and its worktree with it. Retry the item to build it again, or check it and merge it yourself",
      true,
    );
  else if (i.auditConfigured && i.audit && !i.audit.ok)
    set("security", "fail", `Audit failed: ${i.audit.detail}`);
  else if (concerns.length > 0) set("security", "fail", `Reviewer: ${concerns.join("; ")}`);
  else if (!reviewed && !(i.auditConfigured && !i.audit))
    set(
      "security",
      "pass",
      i.auditConfigured ? "Audit clean; docs-only change" : "Docs-only change",
    );
  else if ((i.auditConfigured && !i.audit) || !i.review)
    set(
      "security",
      "pending",
      i.auditConfigured && !i.audit
        ? "Audit not run yet"
        : "Waiting for the reviewer's security pass",
    );
  else
    set(
      "security",
      "pass",
      i.auditConfigured
        ? `Audit clean; ${i.audit?.detail ?? ""}`.trim()
        : "Reviewer found no security concerns",
    );

  const ui = paths.filter(isUiFile);
  if (ui.length === 0) set("ui_evidence", "skipped", "No UI files changed");
  else if (i.revert)
    set("ui_evidence", "skipped", "A revert: it restores UI that was reviewed with screenshots");
  else if (i.evidence === true) set("ui_evidence", "pass", "Screenshots attached");
  else if (i.evidence === null) set("ui_evidence", "pending", "Checking for screenshots");
  else
    set(
      "ui_evidence",
      "fail",
      `UI files changed (${list(ui)}) but no screenshots were attached with attach_evidence`,
    );

  const checks = ORDER.flatMap((n) => {
    const c = out.get(n);
    return c ? [c] : [];
  });
  const nonEscalate = checks.filter((c) => !c.escalate);
  const outcome: ChecksOutcome = nonEscalate.some((c) => c.state === "fail")
    ? "fail"
    : nonEscalate.some((c) => c.state === "pending")
      ? "pending"
      : checks.some((c) => c.escalate)
        ? "escalate"
        : "pass";
  return { checks, outcome };
}

/** Checks that failed (for fix prompts and reasons). */
export function failedChecks(checks: MergeCheck[]): MergeCheck[] {
  return checks.filter((c) => c.state === "fail");
}

/** True when two check lists say the same (ignoring timestamps). */
export function sameChecks(a: MergeCheck[], b: MergeCheck[]): boolean {
  const strip = (l: MergeCheck[]) => JSON.stringify(l.map(({ at: _at, ...rest }) => rest));
  return strip(a) === strip(b);
}
