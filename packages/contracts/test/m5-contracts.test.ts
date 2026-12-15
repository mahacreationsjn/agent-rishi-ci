import { describe, expect, it } from "vitest";
import {
  compareEvalRuns,
  computeCacheHitRate,
  type EvalTaskRunResult,
  summarizeEvalRuns,
} from "../src";

const run = (patch: Partial<EvalTaskRunResult> = {}): EvalTaskRunResult => ({
  taskId: "gt-01",
  passed: true,
  reviseRounds: 0,
  slopFindings: 0,
  tokens: {
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 3000,
    cacheWriteTokens: 0,
  },
  costUsd: 0.1,
  cacheHitRate: 0.75,
  durationMs: 10_000,
  variant: "baseline",
  error: null,
  ...patch,
});

describe("golden task eval metrics", () => {
  it("computes cache hit rates, aggregate KPIs, and comparison deltas", () => {
    expect(
      computeCacheHitRate({
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 3000,
        cacheWriteTokens: 0,
      }),
    ).toBe(0.75);
    expect(
      computeCacheHitRate({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBe(0);

    const base = [
      run({ taskId: "gt-01", passed: true, costUsd: 0.2, reviseRounds: 1, slopFindings: 1 }),
      run({ taskId: "gt-02", passed: false, costUsd: 0.2, reviseRounds: 2, slopFindings: 1 }),
    ];
    const agg = summarizeEvalRuns(base);
    expect(agg.passRate).toBe(0.5);
    expect(agg.costPerSuccessfulTaskUsd).toBe(0.4);
    expect(agg.avgReviseRounds).toBe(1.5);
    expect(agg.avgSlopFindings).toBe(1);
    expect(agg.overallCacheHitRate).toBe(0.75);

    const cand = [
      run({
        taskId: "gt-01",
        variant: "candidate",
        passed: true,
        costUsd: 0.12,
        reviseRounds: 0,
        slopFindings: 0,
      }),
      run({
        taskId: "gt-02",
        variant: "candidate",
        passed: true,
        costUsd: 0.12,
        reviseRounds: 0,
        slopFindings: 0,
      }),
    ];
    const report = compareEvalRuns(base, cand);
    expect(report.gatePassed).toBe(true);
    expect(report.passRateDelta).toBe(0.5);
    expect(report.costPerSuccessDeltaUsd).toBe(-0.28);
    expect(report.costDeltaPct).toBe(-70);
    expect(report.reviseRoundsDelta).toBe(-1.5);
    expect(report.summary).toContain("Eval gate PASSED");

    const regressed = compareEvalRuns(cand, [
      run({ taskId: "gt-01", variant: "broken", passed: false }),
      run({ taskId: "gt-02", variant: "broken", passed: true }),
    ]);
    expect(regressed.gatePassed).toBe(false);
    expect(regressed.summary).toContain("Eval gate FAILED");
  });

  it("handles zero-pass eval runs without dividing by zero", () => {
    const agg = summarizeEvalRuns([run({ passed: false, costUsd: 0.3 })]);
    expect(agg.passRate).toBe(0);
    expect(agg.costPerSuccessfulTaskUsd).toBeNull();
  });
});
