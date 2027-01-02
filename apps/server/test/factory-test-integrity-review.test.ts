import { FactoryLimits, FactoryTuning, type ReviewVerdict } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { evaluateChecks, failedChecks } from "../src/services/factory/checks";
import type { FactoryPr } from "../src/services/factory/github-port";
import { fixPrompt } from "../src/services/factory/prompts";
import { recheckPrompt } from "../src/services/factory/prompts-integration";
import { preReviewBlocks } from "../src/services/factory/review-comments";
import { testIntegrityBrief } from "../src/services/factory/test-integrity";

/**
 * Issue #230: findings a reviewer may settle wait for the review before failing the `tests`
 * merge check, and the reviewer answers for each file in its note.
 */

const approve = (note?: string): ReviewVerdict => ({
  verdict: "approve",
  summary: "Looks good",
  criteria: [{ criterion: "works", met: true }],
  vision: { aligned: true },
  tests: { adequate: true, ...(note ? { note } : {}) },
  security: { concerns: [] },
  lessons: [],
});

const limits = FactoryLimits.parse({
  maxConcurrentSessions: 2,
  maxMergesPerDay: 3,
  dailyBudget: { usd: 5 },
  protectedPaths: [],
  allowDeploys: true,
});

interface Case {
  review?: ReviewVerdict | null;
  approvedHead?: string | null;
  headSha?: string;
  type?: "bug" | "feature" | "docs";
  files?: string[];
  revert?: boolean;
  exactRevert?: boolean;
}

function run(testPatches: Array<{ path: string; patch: string | null }>, opts: Case = {}) {
  const headSha = opts.headSha ?? "deadbeef";
  const pr: FactoryPr = {
    ref: { number: 20, url: "https://github.com/acme/app/pull/20", state: "open" },
    title: "Fix bug",
    body: "Fixes #9\n\n## Test results\n- `pnpm test`: 10 passed",
    headSha,
    headBranch: "agent-rishi/fix",
    baseBranch: "main",
    checks: "success",
    failedChecks: [],
    mergeable: "mergeable",
    additions: 12,
    deletions: 4,
    files: opts.files ?? ["src/calc.ts", "test/live.test.ts"],
    testPatches,
  };
  const review = opts.review === undefined ? null : opts.review;
  return evaluateChecks({
    pr,
    issueTitle: "Fix bug",
    review,
    approvedHead: opts.approvedHead === undefined ? (review ? headSha : null) : opts.approvedHead,
    reviewer: review ? "codex" : null,
    type: opts.type ?? "bug",
    evidence: null,
    testOutput: true,
    audit: null,
    auditConfigured: false,
    ciTimedOut: true,
    limits,
    tuning: FactoryTuning.parse({}),
    largeChange: null,
    areas: { globs: [], topics: [] },
    base: "main",
    now: new Date().toISOString(),
    revert: opts.revert,
    exactRevert: opts.exactRevert,
  });
}

const testCheck = (res: ReturnType<typeof run>) => res.checks.find((c) => c.name === "tests");

const patch = (...lines: string[]) =>
  [
    "diff --git a/test/live.test.ts b/test/live.test.ts",
    "--- a/test/live.test.ts",
    "+++ b/test/live.test.ts",
    ...lines,
  ].join("\n");

const conditionalSkip = patch(
  "+describe.skipIf(!LIVE)('live', () => {",
  "+  expect(true).toBe(true);",
  "+});",
);
const fewerAssertions = patch(
  "-expect(calc(2)).toBe(4);",
  "-expect(calc(3)).toBe(9);",
  "+expect(calc(2)).toBe(4);",
);
const removedTestFile = [
  "diff --git a/test/live.test.ts b/test/live.test.ts",
  "deleted file mode 100644",
  "--- a/test/live.test.ts",
  "+++ /dev/null",
  "@@ -1,3 +0,0 @@",
  "-expect(calc(2)).toBe(4);",
].join("\n");
const onlyAdded = patch("+it.only('focus', () => {", "+  expect(true).toBe(true);", "+});");

const settleableCases = [
  ["a conditional skip", conditionalSkip],
  ["fewer assertions", fewerAssertions],
  ["a removed test file", removedTestFile],
] as const;

describe("findings a reviewer may settle wait for the review (#230)", () => {
  it.each(settleableCases)("keeps %s pending before there is a review", (_name, text) => {
    const res = run([{ path: "test/live.test.ts", patch: text }]);
    expect(testCheck(res)?.state).toBe("pending");
    expect(testCheck(res)?.detail).toContain("reviewer decides about these files");
    expect(testCheck(res)?.detail).toContain("test/live.test.ts");
    expect(res.outcome).toBe("pending");
  });

  it.each(settleableCases)("passes %s after a review that names the file", (_name, text) => {
    const res = run([{ path: "test/live.test.ts", patch: text }], {
      review: approve("test/live.test.ts: this is right"),
    });
    expect(testCheck(res)?.state).toBe("pass");
    expect(res.outcome).toBe("pass");
  });

  it.each(settleableCases)("fails %s after a review that doesn't name the file", (_name, text) => {
    const res = run([{ path: "test/live.test.ts", patch: text }], {
      review: approve("looks fine"),
    });
    expect(testCheck(res)?.state).toBe("fail");
    expect(testCheck(res)?.detail).toContain("test/live.test.ts");
    expect(res.outcome).toBe("fail");
    const revise = fixPrompt(
      { pr: { number: 20 } } as Parameters<typeof fixPrompt>[0],
      failedChecks(res.checks),
    );
    expect(revise).toContain("test/live.test.ts");
  });

  it("fails `.only` at once, before any review", () => {
    const res = run([{ path: "test/live.test.ts", patch: onlyAdded }]);
    expect(testCheck(res)?.state).toBe("fail");
    expect(res.outcome).toBe("fail");
  });

  it("fails a mix of settleable and immediate findings at once", () => {
    const res = run([{ path: "test/live.test.ts", patch: `${conditionalSkip}\n${onlyAdded}` }]);
    expect(testCheck(res)?.state).toBe("fail");
    expect(testCheck(res)?.detail).toContain(".only");
    expect(res.outcome).toBe("fail");
  });

  it("waits for a re-review on a new head after the review", () => {
    const res = run([{ path: "test/live.test.ts", patch: conditionalSkip }], {
      review: approve("test/live.test.ts: this is right"),
      approvedHead: "oldhead",
      headSha: "newhead",
    });
    expect(testCheck(res)?.state).toBe("pending");
    expect(res.outcome).toBe("pending");
  });

  it("keeps a revert pending before a review, as before", () => {
    const res = run([{ path: "test/live.test.ts", patch: conditionalSkip }], { revert: true });
    expect(testCheck(res)?.state).toBe("pending");
    expect(res.outcome).toBe("pending");
  });

  it("passes an exact revert with a settleable finding, as before", () => {
    const res = run([{ path: "test/live.test.ts", patch: conditionalSkip }], {
      revert: true,
      exactRevert: true,
      review: approve("Automated revert check"),
    });
    expect(testCheck(res)?.state).toBe("pass");
    expect(res.outcome).toBe("pass");
  });

  it("gets a reviewer for a docs-only change with a settleable finding", () => {
    const res = run([{ path: "test/live.test.ts", patch: conditionalSkip }], {
      type: "docs",
      files: ["docs/guide.md"],
    });
    expect(res.checks.find((c) => c.name === "review")?.state).toBe("pending");
    expect(testCheck(res)?.state).toBe("pending");
    expect(res.outcome).toBe("pending");
  });

  it("tells the reviewer which files and what was found, and that its note must answer", () => {
    const block = preReviewBlocks(
      { title: "Fix bug", acceptanceCriteria: [], investigation: null },
      {
        files: ["src/calc.ts", "test/live.test.ts"],
        qualityPatches: [],
        testPatches: [{ path: "test/live.test.ts", patch: conditionalSkip }],
      },
      false,
    );
    expect(block).toContain("<test_integrity>");
    expect(block).toContain("test/live.test.ts");
    expect(block).toContain("Skips tests of `test/live.test.ts` under a condition");
    expect(block).toContain("tests.note");
  });

  it("tells a re-reviewer on a new head about settleable findings", () => {
    const brief = testIntegrityBrief([{ path: "test/live.test.ts", patch: conditionalSkip }]);
    const item = {
      id: "i1",
      title: "Fix bug",
      type: "bug",
      pr: { number: 20, url: "https://github.com/acme/app/pull/20", state: "open" },
      review: approve("earlier"),
      nudges: {},
    } as unknown as Parameters<typeof recheckPrompt>[0];
    const prompt = recheckPrompt(item, "oldhead", "newhead", "main", false, "commits", brief);
    expect(prompt).toContain("<test_integrity>");
    expect(prompt).toContain("test/live.test.ts");
  });
});
