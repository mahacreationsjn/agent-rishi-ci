import {
  analyzeTestIntegrity,
  type MergeCheckState,
  type ReviewVerdict,
  reviewerMaySettle,
  type TestIntegrityFinding,
  type TestIntegrityReport,
  type TestPatchInput,
} from "@agent-rishi/contracts";

/**
 * The reviewer's part on test-integrity findings it may settle (`test-integrity.ts`): which
 * files, with what was found in each, and that its `tests.note` must answer for every one.
 * Empty when there is nothing for the reviewer to decide about.
 */
export function testIntegrityBrief(patches: readonly TestPatchInput[] | undefined): string {
  const findings = analyzeTestIntegrity(patches ?? [], "").findings.filter((f) =>
    reviewerMaySettle(f.kind),
  );
  if (findings.length === 0) return "";
  return [
    "<test_integrity>",
    "The factory's test-integrity check found changes in these test files that only your review can settle. Answer for every file in `tests.note` of your verdict: name the file and say why the change is right, or request changes.",
    ...findings.map((f) => `- ${f.detail}`),
    "</test_integrity>",
  ].join("\n");
}

/** Whether the item's verdict was made for the PR's current head. */
export function reviewCoversHead(input: {
  review: ReviewVerdict | null;
  approvedHead: string | null;
  recheck?: string | null;
  headSha: string | null | undefined;
}): boolean {
  return Boolean(
    input.review && input.headSha && input.approvedHead === input.headSha && !input.recheck,
  );
}

function settleableFindings(report: TestIntegrityReport): TestIntegrityFinding[] {
  return report.findings.filter((f) => reviewerMaySettle(f.kind));
}

/** Whether a docs-only change has a finding only a reviewer can settle. */
export function docsNeedsReviewer(patches: readonly TestPatchInput[] | undefined): boolean {
  return settleableFindings(analyzeTestIntegrity(patches ?? [], "")).length > 0;
}

/**
 * The `tests` check's part on test-integrity findings: findings a reviewer may settle wait as
 * pending while no review covers the head, a revert waits as before, and anything else fails.
 */
export function judgeTestIntegrity(input: {
  patches: readonly TestPatchInput[] | undefined;
  /** The reviewer's tests note, when a review covers the head. */
  note: string | undefined;
  covered: boolean;
  revert: boolean;
  hasReview: boolean;
}): { state: MergeCheckState; detail: string } | null {
  const all = analyzeTestIntegrity(input.patches ?? [], "");
  if (!input.covered && !all.clean) {
    const settleable = settleableFindings(all);
    if (input.revert && !input.hasReview) return { state: "pending", detail: all.summary };
    if (settleable.length === all.findings.length)
      return {
        state: "pending",
        detail: `The reviewer decides about these files: ${settleable.map((f) => f.detail).join("; ")}`,
      };
    return { state: "fail", detail: all.summary };
  }
  if (input.covered) {
    const open = analyzeTestIntegrity(input.patches ?? [], input.note);
    if (!open.clean) return { state: "fail", detail: open.summary };
  }
  return null;
}
