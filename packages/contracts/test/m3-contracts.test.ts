import { describe, expect, it } from "vitest";
import {
  analyzeTestIntegrity,
  evaluateOperationalCaps,
  FactoryLimits,
  FactoryReproductionReport,
} from "../src";

describe("M3 contracts: operational caps & test integrity", () => {
  it("applies no operational cap that isn't set", () => {
    const long = { turns: 400, toolCalls: 1_900, retries: 9, elapsedMs: 10 * 60 * 60_000 };
    expect(FactoryLimits.parse({}).operationalCaps).toBeUndefined();
    for (const caps of [undefined, null, {}, { reviewer: { maxTurns: 1 } }]) {
      expect(evaluateOperationalCaps("builder", long, caps).exceeded).toBe(false);
    }
    // One limit set leaves the others off.
    expect(
      evaluateOperationalCaps("builder", long, { builder: { maxTurns: 10 } }).breaches,
    ).toEqual(["turns 400 > 10"]);
  });

  it("lists every breach of the caps set for a role, and none at the limit", () => {
    const { operationalCaps } = FactoryLimits.parse({
      operationalCaps: {
        reviewer: { maxTurns: 15, maxToolCalls: 45, maxRetries: 2, maxExecutionMs: 15 * 60_000 },
      },
    });
    const at = { turns: 15, toolCalls: 45, retries: 2, elapsedMs: 15 * 60_000 };
    expect(evaluateOperationalCaps("reviewer", at, operationalCaps).exceeded).toBe(false);

    const over = evaluateOperationalCaps(
      "reviewer",
      { turns: 16, toolCalls: 46, retries: 3, elapsedMs: 16 * 60_000 },
      operationalCaps,
    );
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
    // An added line `++ /dev/null` reads as `+++ /dev/null`, but only the header says a file went.
    const disguised = analyzeTestIntegrity([
      {
        path: "test/baz.test.ts",
        patch: `@@ -1,2 +1,3 @@\n+++ /dev/null\n+it.skip("x", () => {});`,
      },
    ]);
    expect(disguised.findings.map((f) => f.kind)).toEqual(["skip_added"]);
    // A test file GitHub sent no patch for (too large, binary) can't pass unseen.
    expect(analyzeTestIntegrity([{ path: "test/huge.test.ts", patch: null }]).findings).toEqual([
      expect.objectContaining({ kind: "patch_missing", file: "test/huge.test.ts" }),
    ]);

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
