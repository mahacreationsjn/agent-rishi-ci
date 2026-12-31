import { describe, expect, it } from "vitest";
import {
  BudgetCreate,
  BudgetPatch,
  EventEnvelope,
  ModelPrice,
  RateLimitWindow,
  SessionUsage,
  UsageBudget,
  UsageEntry,
  UsageQuery,
  UsageSettings,
  UtilityUsageReceipt,
} from "../src";

const totals = {
  inputTokens: 10,
  outputTokens: 20,
  cacheReadTokens: 300,
  cacheWriteTokens: 40,
  reasoningTokens: 5,
  costUsd: 0.12,
  estimatedCostUsd: 0,
  unpricedTurns: 0,
  turns: 1,
  sessions: 1,
  cacheHitRate: 0.86,
};

describe("usage contracts", () => {
  it("takes a budget's DELETE revision only as a whole number", async () => {
    const { BudgetRemoveQuery } = await import("../src/usage");
    expect(BudgetRemoveQuery.parse({ revision: "7" })).toEqual({ revision: 7 });
    expect(BudgetRemoveQuery.parse({ revision: "1000000000000000" }).revision).toBe(1e15);
    expect(BudgetRemoveQuery.parse({ revision: String(Number.MAX_SAFE_INTEGER) }).revision).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    for (const revision of ["", " ", "1.5", "-1", "x", "99999999999999999999"]) {
      expect(BudgetRemoveQuery.safeParse({ revision }).success).toBe(false);
    }
  });

  it("fills settings defaults", () => {
    expect(UsageSettings.parse({})).toEqual({
      prices: [],
      budgets: [],
      rateLimitWarnPercent: 85,
      timezone: null,
      revision: 0,
      allowances: [],
      episodes: [],
      failClosedUnpriced: false,
      inrPerUsd: 85,
    });
    // A budget saved before F10b only alerts; one added from then on stops work.
    expect(
      UsageBudget.parse({ id: "b1", projectId: null, period: "daily", limitUsd: 5 }),
    ).toMatchObject({ stop: false, role: null, connection: null, perRun: false });
    expect(BudgetCreate.parse({ projectId: null, period: "daily", limitUsd: 5 }).stop).toBe(true);
    // A change names only what it changes.
    expect(BudgetPatch.parse({ limitUsd: 9 })).toEqual({ limitUsd: 9 });
    expect(BudgetPatch.safeParse({ connection: "sarvam" }).success).toBe(false);
    expect(
      UsageBudget.parse({ id: "b1", projectId: null, period: "daily", limitUsd: 5 }),
    ).toMatchObject({ warnAtPercent: 80, enabled: true });
    expect(
      UsageBudget.safeParse({ id: "b", projectId: null, period: "daily", limitUsd: 0 }).success,
    ).toBe(false);
  });

  it("round-trips ledger rows, prices, limits and session usage", () => {
    const entry = {
      sessionId: "s1",
      turnId: "t1",
      projectId: null,
      provider: "claude",
      connectionId: "c1",
      model: "claude-sonnet-4-5",
      role: "agent",
      source: "user",
      automationId: null,
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      reasoningTokens: 0,
      reportedCostUsd: 0.01,
      costUsd: 0.01,
      costSource: "reported",
      ts: "2026-11-07T10:00:00.000Z",
    };
    expect(UsageEntry.parse(entry)).toEqual(entry);
    const price = {
      provider: "codex",
      model: "gpt-5.2",
      inputPerMTok: 1.75,
      outputPerMTok: 14,
      cacheReadPerMTok: 0.175,
      cacheWritePerMTok: 0,
      asOf: "2026-11-07",
    };
    expect(ModelPrice.parse(price)).toEqual(price);
    const window = {
      provider: "claude",
      windowId: "5h",
      label: "5-hour",
      status: "warning",
      usedPercent: 91,
      usedPercentAt: "2026-11-07T09:30:00.000Z",
      resetsAt: "2026-11-07T12:00:00.000Z",
      observedAt: "2026-11-07T10:00:00.000Z",
      stale: false,
    };
    expect(RateLimitWindow.parse(window)).toEqual(window);
    // A status-only reading: no percentage, so no time for one.
    const statusOnly = { ...window, status: "ok", usedPercent: null, usedPercentAt: null };
    expect(RateLimitWindow.parse(statusOnly)).toEqual(statusOnly);
    const subagent = {
      itemId: "toolu_1",
      costUsd: 0.0421,
      costSource: "estimated",
      models: [
        {
          model: "claude-haiku-5-5",
          label: "Haiku 5.5",
          inputTokens: 12,
          outputTokens: 900,
          cacheReadTokens: 410_000,
          cacheWriteTokens: 38_000,
          reasoningTokens: 0,
          costUsd: 0.0421,
          costSource: "estimated",
        },
      ],
    };
    const session = {
      sessionId: "s1",
      totals,
      billing: "subscription",
      turns: [],
      subagents: [subagent],
    };
    expect(SessionUsage.parse(session)).toEqual(session);
    // A response from before subagent costs reads as having none.
    const { subagents: _none, ...older } = session;
    expect(SessionUsage.parse(older).subagents).toEqual([]);
  });

  it("validates report queries", () => {
    expect(UsageQuery.safeParse({ from: "2026-11-01", to: "2026-11-07" }).success).toBe(true);
    expect(UsageQuery.safeParse({ from: "yesterday", to: "2026-11-07" }).success).toBe(false);
  });

  it("round-trips F10b1b hold, operation status, routing skip, and queue schemas", async () => {
    const {
      BudgetStatus,
      CompactSessionResponse,
      QueuedMessage,
      RouteSkipReason,
      RunnerCommand,
      RunnerCommandResults,
      StartSessionResponse,
    } = await import("../src");
    const hold = {
      budgetId: "b1",
      periodStart: "2026-11-07",
      sessionId: null,
      spentUsd: 5,
      limitUsd: 5,
      reason: "Daily budget reached: $5.00 of $5.00",
    };
    expect(
      BudgetStatus.parse({
        budget: { id: "b1", projectId: null, period: "daily", limitUsd: 5 },
        periodStart: "2026-11-07",
        spentUsd: 5,
        percent: 100,
        state: "exceeded",
      }).held,
    ).toEqual({ starts: 0, messages: 0, compactions: 0 });
    expect(CompactSessionResponse.parse({ status: "held", heldBy: [hold] })).toEqual({
      status: "held",
      heldBy: [hold],
    });
    expect(
      StartSessionResponse.parse({ status: "queued", sessionId: "s1", behind: [], heldBy: [hold] }),
    ).toMatchObject({ status: "queued", heldBy: [hold] });
    expect(
      QueuedMessage.parse({
        id: "q1",
        sessionId: "s1",
        input: { text: "", attachments: [] },
        createdAt: "2026-11-07T10:00:00.000Z",
        kind: "compact",
        orderKey: 4,
        heldBy: [hold],
        uncertain: true,
      }),
    ).toMatchObject({ kind: "compact", orderKey: 4, uncertain: true });
    expect(RouteSkipReason.parse("budget")).toBe("budget");
    expect(RunnerCommand.parse({ name: "operation.status", operationId: "op1" })).toEqual({
      name: "operation.status",
      operationId: "op1",
    });
    expect(
      RunnerCommandResults["operation.status"].parse({
        found: true,
        instanceId: "inst-1",
        state: "succeeded",
        resumeToken: "rt-1",
      }),
    ).toMatchObject({ found: true, state: "succeeded", resumeToken: "rt-1" });
  });
});

describe("a small job's usage receipt (§7.4)", () => {
  const receipt = {
    jobId: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
    job: "session title",
    provider: "claude",
    model: "claude-haiku-4-5",
    projectId: "p1",
    usage: { inputTokens: 120, outputTokens: 8, cachedInputTokens: 2_000 },
    at: "2026-12-31T10:00:00.000Z",
  };

  it("round-trips as an event, a failed job's too", () => {
    for (const payload of [receipt, { ...receipt, projectId: null, failed: true }]) {
      const event = {
        seq: 1,
        type: "usage.utility.recorded",
        sessionId: null,
        ts: "2026-12-31T10:00:01.000Z",
        payload,
      };
      expect(EventEnvelope.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
    }
  });

  it("refuses negative counts and unknown fields", () => {
    expect(() => UtilityUsageReceipt.parse({ ...receipt, usage: { inputTokens: -1 } })).toThrow();
    expect(() => UtilityUsageReceipt.parse({ ...receipt, sessionId: "s1" })).toThrow();
  });
});
