import { describe, expect, it } from "vitest";
import {
  CONTEXT_CHECKPOINT_DEFAULT_RATIO,
  ContextCheckpointDecision,
  ContextCheckpointSnapshot,
  HygieneSweepReport,
  ImmutableCheckpointBoundaries,
  ToolMetricsSnapshot,
  ToolRetryPolicy,
} from "../src";

describe("M6 contracts: tool reliability, context checkpoints, and hygiene sweep", () => {
  it("parses ToolRetryPolicy defaults and enforces bounds", () => {
    // No deadline unless a tool sets one: some wait for a person or an image on purpose.
    expect(ToolRetryPolicy.parse({})).toEqual({
      maxRetries: 0,
      backoffMs: 250,
      retryOnTimeout: false,
    });
    expect(ToolRetryPolicy.safeParse({ timeoutMs: 10 }).success).toBe(false);
    expect(ToolRetryPolicy.safeParse({ maxRetries: 10 }).success).toBe(false);
    expect(CONTEXT_CHECKPOINT_DEFAULT_RATIO).toBe(0.72);
  });

  it("validates ToolMetricsSnapshot and ContextCheckpointDecision", () => {
    const metrics = ToolMetricsSnapshot.parse({
      totalCalls: 4,
      failedCalls: 1,
      overallFailureRate: 0.25,
      tools: [
        {
          tool: "sample_tool",
          totalCalls: 4,
          successCalls: 3,
          failedCalls: 1,
          timeoutCalls: 1,
          outputValidationFailures: 0,
          failureRate: 0.25,
          avgLatencyMs: 42.5,
          p95LatencyMs: 120,
          maxLatencyMs: 120,
          errorCodes: { timeout: 1 },
        },
      ],
    });
    expect(metrics.tools[0]?.timeoutCalls).toBe(1);

    const decision = ContextCheckpointDecision.parse({
      shouldCheckpoint: true,
      reason: "75% context usage",
      contextTokens: 150_000,
      contextWindow: 200_000,
      utilizationRatio: 0.75,
      thresholdRatio: 0.72,
      recommendedAction: "compact",
    });
    expect(decision.shouldCheckpoint).toBe(true);
  });

  it("enforces immutable boundaries on checkpoints and read-only audit flags on hygiene reports", () => {
    expect(
      ImmutableCheckpointBoundaries.safeParse({
        ownerApprovalsLocked: false,
        budgetLedgerLocked: true,
        githubStateLocked: true,
        securityPoliciesLocked: true,
      }).success,
    ).toBe(false);

    const snap = ContextCheckpointSnapshot.parse({
      id: "cp-1",
      projectId: "p-1",
      sessionId: "s-1",
      workKey: "issue:10",
      createdAt: "2026-12-13T18:00:00.000Z",
      utilizationRatio: 0.75,
      contextTokens: 150_000,
      contextWindow: 200_000,
      recommendedAction: "compact",
      changedFiles: ["apps/server/src/index.ts"],
      lastTestCommand: "pnpm test",
      pendingStep: "Run integration tests",
      handoffBrief: "Resume issue:10",
      metrics: {
        tier: "short-term",
        briefChars: 120,
        estimatedTokens: 30,
        baselineChars: 1200,
        savedChars: 1080,
        savedPercent: 90,
        reportRefsCount: 1,
        modelCalls: 0,
      },
      refs: [],
      immutable: {
        ownerApprovalsLocked: true,
        budgetLedgerLocked: true,
        githubStateLocked: true,
        securityPoliciesLocked: true,
      },
    });
    expect(snap.immutable.ownerApprovalsLocked).toBe(true);

    const report = HygieneSweepReport.parse({
      scannedFiles: 3,
      findings: [
        {
          file: "src/old.ts",
          kind: "todo_drift",
          severity: "medium",
          detail: "Added 2 TODO items",
        },
      ],
      readOnlyAudit: true,
      requiresOwnerOrFactoryApproval: true,
      summary: "Found 1 audit item",
    });
    expect(report.readOnlyAudit).toBe(true);
  });
});
