import { FactoryLimits, FactoryTuning, type ReviewVerdict } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateChecks } from "../src/services/factory/checks";
import type { FactoryPr } from "../src/services/factory/github-port";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

const approve: ReviewVerdict = {
  verdict: "approve",
  summary: "Looks good",
  criteria: [{ criterion: "works", met: true }],
  vision: { aligned: true },
  tests: { adequate: true },
  security: { concerns: [] },
  lessons: [],
};

function prWithTestPatches(
  files: string[],
  testPatches: Array<{ path: string; patch: string | null }>,
): FactoryPr {
  return {
    ref: { number: 20, url: "https://github.com/acme/app/pull/20", state: "open" },
    title: "Fix bug",
    body: "Fixes #9\n\n## Test results\n- `pnpm test`: 10 passed",
    headSha: "deadbeef",
    headBranch: "agent-rishi/fix",
    baseBranch: "main",
    checks: "success",
    failedChecks: [],
    mergeable: "mergeable",
    additions: 12,
    deletions: 4,
    files,
    testPatches,
  };
}

let env: FactoryEnv;
afterEach(() => env?.close());
const { enable, item, tick } = factorySteps(() => env);

describe("M3 Test Integrity & Reproduction Evidence Gates", () => {
  it("fails the PR `tests` merge check when test patches introduce `.skip`, `.only`, or delete assertions", () => {
    const tampered = evaluateChecks({
      pr: prWithTestPatches(
        ["src/calc.ts", "test/calc.test.ts"],
        [
          {
            path: "test/calc.test.ts",
            patch: [
              "diff --git a/test/calc.test.ts b/test/calc.test.ts",
              "--- a/test/calc.test.ts",
              "+++ b/test/calc.test.ts",
              "-expect(calc(2)).toBe(4);",
              "+it.skip('skipped failing test', () => {});",
            ].join("\n"),
          },
        ],
      ),
      issueTitle: "Fix bug",
      review: approve,
      approvedHead: "deadbeef",
      reviewer: "codex",
      type: "bug",
      evidence: true,
      testOutput: true,
      audit: null,
      auditConfigured: false,
      ciTimedOut: true,
      limits: FactoryLimits.parse({
        maxConcurrentSessions: 2,
        maxMergesPerDay: 3,
        dailyBudget: { usd: 5 },
        protectedPaths: [],
        allowDeploys: true,
      }),
      tuning: FactoryTuning.parse({}),
      largeChange: null,
      areas: { globs: [], topics: [] },
      base: "main",
      now: new Date().toISOString(),
    });

    expect(tampered.outcome).toBe("fail");
    const check = tampered.checks.find((c) => c.name === "tests");
    expect(check?.state).toBe("fail");
    expect(check?.detail).toContain("Test integrity violation");
  });

  it("waits for the diff when GitHub didn't give it, instead of passing the tests unseen", () => {
    const { testPatches: _none, ...pr } = prWithTestPatches(
      ["src/calc.ts", "test/calc.test.ts"],
      [],
    );
    const res = evaluateChecks({
      pr: { ...pr, diffUnread: true },
      issueTitle: "Fix bug",
      review: approve,
      approvedHead: "deadbeef",
      reviewer: "codex",
      type: "bug",
      evidence: true,
      testOutput: true,
      audit: null,
      auditConfigured: false,
      ciTimedOut: true,
      limits: FactoryLimits.parse({
        maxConcurrentSessions: 2,
        maxMergesPerDay: 3,
        dailyBudget: { usd: 5 },
        protectedPaths: [],
        allowDeploys: true,
      }),
      tuning: FactoryTuning.parse({}),
      largeChange: null,
      areas: { globs: [], topics: [] },
      base: "main",
      now: new Date().toISOString(),
    });
    expect(res.checks.find((c) => c.name === "tests")).toMatchObject({ state: "pending" });
    expect(res.outcome).not.toBe("pass");
  });

  it("blocks `factory_report_reproduction` when reproduced=true lacks failing evidence, testPath, or uses exitCode=0", async () => {
    env = createFactoryEnv();
    enable("software_factory");
    const issue = env.gh.openIssue({
      projectId: env.project.id,
      title: "Crash on empty input",
      author: "agent-rishi",
      labels: ["bug"],
    });
    await tick();
    const found = env.factory.data
      .items(env.project.id)
      .find((i) => i.issue?.number === issue.number);
    if (!found) throw new Error("expected bug item");
    const id = found.id;
    const builder = env.repo.get(item(id).builderSessionId as string);

    await expect(
      env.factory.reportReproduction(builder, {
        reproduced: true,
        summary: "Claims bug exists without proof",
      }),
    ).rejects.toMatchObject({ code: "missing_reproduction_test" });

    await expect(
      env.factory.reportReproduction(builder, {
        reproduced: true,
        summary: "Claims bug exists without failing output",
        testPath: "test/crash.test.ts",
      }),
    ).rejects.toMatchObject({ code: "missing_reproduction_evidence" });

    await expect(
      env.factory.reportReproduction(builder, {
        reproduced: true,
        summary: "Exited zero",
        command: "pnpm test test/crash.test.ts",
        exitCode: 0,
        evidence: "PASS",
        testPath: "test/crash.test.ts",
      }),
    ).rejects.toMatchObject({ code: "zero_exit_code" });

    const valid = await env.factory.reportReproduction(builder, {
      reproduced: true,
      summary: "Throws TypeError on empty input",
      command: "pnpm test test/crash.test.ts",
      exitCode: 1,
      evidence: "FAIL test/crash.test.ts: expected undefined to equal 0",
      testPath: "test/crash.test.ts",
    });
    expect(valid.recorded).toBe(true);
    expect(valid.next).toContain("Create fix");
  });
});
