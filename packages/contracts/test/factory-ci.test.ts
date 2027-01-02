import { FactoryItem, FactoryUnrelatedCiReport, UnrelatedCiRerun } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";

/** The item's `ciRevise` field (nullable, optional) parses the revise-round context. */
const CiReviseContext = FactoryItem.shape.ciRevise;

const TS = "2027-01-02T09:00:00.000Z";

describe("factory unrelated-CI contracts", () => {
  it("validates and round-trips FactoryUnrelatedCiReport", () => {
    const parsed = FactoryUnrelatedCiReport.parse({
      failingTest: "  apps/runner git for-each-ref  ",
      localCheck: "  pnpm test apps/runner/test/worktree.test.ts (6/6 passed)  ",
      reason: "  Only touched packages/providers; Windows exit 0xC0000142 launching git  ",
      checkName: "ci/windows",
      runUrl: "https://github.com/acme/app/actions/runs/123/job/456",
    });
    expect(parsed).toEqual({
      failingTest: "apps/runner git for-each-ref",
      localCheck: "pnpm test apps/runner/test/worktree.test.ts (6/6 passed)",
      reason: "Only touched packages/providers; Windows exit 0xC0000142 launching git",
      checkName: "ci/windows",
      runUrl: "https://github.com/acme/app/actions/runs/123/job/456",
    });
    expect(
      FactoryUnrelatedCiReport.safeParse({ failingTest: " ", localCheck: "x", reason: "y" })
        .success,
    ).toBe(false);
    expect(
      FactoryUnrelatedCiReport.safeParse({ failingTest: "x", localCheck: "", reason: "y" }).success,
    ).toBe(false);
    expect(
      FactoryUnrelatedCiReport.safeParse({ failingTest: "x", localCheck: "y", reason: "   " })
        .success,
    ).toBe(false);
  });

  it("round-trips CiReviseContext and UnrelatedCiRerun on FactoryItem", () => {
    const revise = CiReviseContext.parse({
      headSha: "abc1234",
      round: 1,
      ciOnly: true,
      failureSummary: "ci/windows (git for-each-ref)",
      failures: [
        {
          check: "ci/windows",
          job: "test-windows",
          url: "https://github.com/acme/app/actions/runs/123/job/456",
          failingTests: ["git for-each-ref"],
          error: "exit 3221225794",
        },
      ],
      priorReview: null,
      startedAt: TS,
    });
    const rerun = UnrelatedCiRerun.parse({
      status: "running",
      failingTest: "git for-each-ref",
      localCheck: "6/6 passed locally",
      reason: "Windows DLL init failure, change is in packages/providers",
      firstFailureSummary: "ci/windows (git for-each-ref)",
      firstFailures: revise?.failures,
      method: "actions_failed_jobs",
      runIds: [123],
      claimedAt: TS,
      requestedAt: TS,
      rerunAt: TS,
    });
    expect(CiReviseContext.parse(JSON.parse(JSON.stringify(revise)))).toEqual(revise);
    expect(UnrelatedCiRerun.parse(JSON.parse(JSON.stringify(rerun)))).toEqual(rerun);
    expect(FactoryItem.shape.ciRevise.parse(revise)).toEqual(revise);
    expect(FactoryItem.shape.unrelatedCiReruns.parse({ abc1234: rerun })).toEqual({
      abc1234: rerun,
    });
    expect(FactoryItem.shape.ciRevise.parse(undefined)).toBeUndefined();
    expect(FactoryItem.shape.unrelatedCiReruns.parse(undefined)).toBeUndefined();
  });
});
