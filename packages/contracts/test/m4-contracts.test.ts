import { describe, expect, it } from "vitest";
import { analyzePrDiffQuality, FactoryScorecardRow, FactoryTuning } from "../src";

describe("M4 contracts: static code quality, clean review default, and scorecard KPIs", () => {
  it("flags duplicate blocks, module bloat, and TODO/ignore drift while ignoring clean/test files", () => {
    const repeated = [
      "+  const normalizedPath = resolveWorkspacePath(projectRoot, requestedPath);",
      "+  if (!normalizedPath.startsWith(projectRoot)) {",
      "+    auditBlockedPathAccess(projectRoot, requestedPath, normalizedPath);",
      "+    throw new Error('Workspace boundary violation detected in path');",
      "+  }",
    ].join("\n");

    const report = analyzePrDiffQuality([
      {
        path: "apps/server/src/a.ts",
        patch: [
          "diff --git a/apps/server/src/a.ts b/apps/server/src/a.ts",
          "+++ b/apps/server/src/a.ts",
          "+export function guardOne(projectRoot: string, requestedPath: string) {",
          repeated,
          "+}",
        ].join("\n"),
      },
      {
        path: "apps/server/src/b.ts",
        patch: [
          "diff --git a/apps/server/src/b.ts b/apps/server/src/b.ts",
          "+++ b/apps/server/src/b.ts",
          "+export function guardTwo(projectRoot: string, requestedPath: string) {",
          repeated,
          "+  // TODO: remove temporary fallback later",
          "+}",
        ].join("\n"),
      },
      {
        path: "apps/server/src/bloat.ts",
        patch: Array.from({ length: 350 }, (_, i) => `+export const line_${i} = ${i};`).join("\n"),
      },
      {
        path: "apps/server/test/ignored.test.ts",
        patch: [repeated, "+// TODO: test fixture should be ignored"].join("\n"),
      },
      {
        path: "README.md",
        patch: [repeated, "+// TODO: docs should be ignored"].join("\n"),
      },
    ]);

    expect(report.clean).toBe(false);
    expect(report.findings.map((f) => `${f.file}:${f.kind}`)).toEqual([
      "apps/server/src/b.ts:todo_or_ignore_drift",
      "apps/server/src/b.ts:duplicate_block",
      "apps/server/src/bloat.ts:large_module_bloat",
    ]);
    expect(report.promptBlock).toContain("<static_quality_report>");
    expect(report.promptBlock).toContain("</static_quality_report>");
  });

  it("returns clean=true and an empty promptBlock when changes are concise and clean", () => {
    const report = analyzePrDiffQuality([
      {
        path: "apps/server/src/clean.ts",
        patch: [
          "+export function addOne(count: number): number {",
          "+  return count + 1;",
          "+}",
        ].join("\n"),
      },
    ]);
    expect(report.clean).toBe(true);
    expect(report.findings).toHaveLength(0);
    expect(report.promptBlock).toBe("");
  });

  it("defaults FactoryTuning.cleanReview to true and accepts optional first-pass KPIs", () => {
    expect(FactoryTuning.parse({}).cleanReview).toBe(true);
    expect(FactoryTuning.parse({ cleanReview: false }).cleanReview).toBe(false);

    const parsed = FactoryScorecardRow.parse({
      key: "codex:gpt-5.5-mini",
      builder: { provider: "codex", model: "gpt-5.5-mini" },
      reviewer: null,
      finished: 4,
      merged: 4,
      failed: 0,
      firstPass: 2,
      reviseRounds: 2,
      reverted: 0,
      medianMergeMs: 60_000,
      costUsd: 1.0,
      costPerMergeUsd: 0.25,
      costPerFirstPassMergeUsd: 0.5,
      firstPassRate: 0.5,
      estimatedUsd: 0,
      unpricedTurns: 0,
      apiEquivalent: false,
      spotChecked: 0,
      spotProblems: 0,
    });
    expect(parsed.costPerFirstPassMergeUsd).toBe(0.5);
    expect(parsed.firstPassRate).toBe(0.5);
  });
});
