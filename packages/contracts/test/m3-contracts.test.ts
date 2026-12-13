import { describe, expect, it } from "vitest";
import {
  analyzeTestIntegrity,
  BUILDER_PILOT_CAPS,
  evaluateOperationalCaps,
  FactoryLimits,
  FactoryReproductionReport,
  REVIEWER_PILOT_CAPS,
  resolveOperationalCaps,
} from "../src";

describe("M3 contracts: operational caps & test integrity", () => {
  it("resolves Decision 3 pilot defaults and evaluates operational breaches", () => {
    expect(resolveOperationalCaps("builder")).toEqual(BUILDER_PILOT_CAPS);
    expect(resolveOperationalCaps("reviewer")).toEqual(REVIEWER_PILOT_CAPS);
    expect(BUILDER_PILOT_CAPS).toMatchObject({
      maxTurns: 40,
      maxToolCalls: 120,
      maxRetries: 3,
      maxExecutionMs: 30 * 60_000,
    });
    expect(REVIEWER_PILOT_CAPS).toMatchObject({
      maxTurns: 15,
      maxToolCalls: 45,
      maxRetries: 2,
      maxExecutionMs: 15 * 60_000,
    });

    const limits = FactoryLimits.parse({
      operationalCaps: { builder: { maxTurns: 10, maxToolCalls: 25 } },
    });
    expect(resolveOperationalCaps("builder", limits.operationalCaps).maxTurns).toBe(10);
    expect(resolveOperationalCaps("builder", limits.operationalCaps).maxRetries).toBe(3);

    const ok = evaluateOperationalCaps("builder", {
      turns: 40,
      toolCalls: 120,
      retries: 3,
      elapsedMs: 30 * 60_000,
    });
    expect(ok.exceeded).toBe(false);

    const over = evaluateOperationalCaps(
      "reviewer",
      { turns: 16, toolCalls: 46, retries: 3, elapsedMs: 16 * 60_000 },
      undefined,
    );
    expect(over.exceeded).toBe(true);
    expect(over.breaches).toHaveLength(4);
    expect(over.summary).toContain("reviewer");
  });

  it("detects .only, .skip, .todo, removed assertions, and relaxed timeouts in test patches", () => {
    const cleanPatch = [
      "diff --git a/test/foo.test.ts b/test/foo.test.ts",
      "--- a/test/foo.test.ts",
      "+++ b/test/foo.test.ts",
      "+it('handles edge case', () => {",
      "+  expect(solve(1)).toBe(2);",
      "+});",
    ].join("\n");
    expect(analyzeTestIntegrity([{ path: "test/foo.test.ts", patch: cleanPatch }]).clean).toBe(
      true,
    );

    const dirtyPatch = [
      "diff --git a/test/bar.test.ts b/test/bar.test.ts",
      "--- a/test/bar.test.ts",
      "+++ b/test/bar.test.ts",
      "-expect(a).toBe(1);",
      "+it.skip('broken case', () => {});",
      "+it.only('focused case', () => {});",
      "+it.todo('later');",
      "+vi.setConfig({ testTimeout: 120000 });",
    ].join("\n");
    const report = analyzeTestIntegrity([{ path: "test/bar.test.ts", patch: dirtyPatch }]);
    expect(report.clean).toBe(false);
    expect(report.findings.map((f) => f.kind)).toEqual(
      expect.arrayContaining([
        "only_added",
        "skip_added",
        "todo_added",
        "assertions_removed",
        "timeout_relaxed",
      ]),
    );
  });

  it("allows un-skipping tests cleanly and ignores deleted test files", () => {
    const unskipPatch = [
      "diff --git a/test/bar.test.ts b/test/bar.test.ts",
      "--- a/test/bar.test.ts",
      "+++ b/test/bar.test.ts",
      "-it.skip('works', () => {",
      "+it('works', () => {",
      "+  expect(1).toBe(1);",
    ].join("\n");
    expect(analyzeTestIntegrity([{ path: "test/bar.test.ts", patch: unskipPatch }]).clean).toBe(
      true,
    );

    const parsed = FactoryReproductionReport.parse({
      reproduced: true,
      summary: "Throws on empty",
      command: "pnpm test test/save.test.ts",
      exitCode: 1,
      evidence: "FAIL test/save.test.ts",
      testPath: "test/save.test.ts",
    });
    expect(parsed.exitCode).toBe(1);
  });
});
