import type { BudgetStopEpisode } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import type { usageLedger } from "../src/db/schema-usage";
import {
  answerResolution,
  endEpisode,
  episodeKey,
  keyOf,
  round,
} from "../src/services/usage/episode-helpers";
import { toLedgerRow } from "../src/services/usage/ledger-row";

const NOW = "2026-11-10T10:00:00.000Z";

const episode = (overrides: Partial<BudgetStopEpisode> = {}): BudgetStopEpisode => ({
  id: "episode-1",
  budgetId: "budget-1",
  period: "2026-11-01",
  timezone: "UTC",
  sessionId: null,
  limitUsd: 10,
  startedAt: NOW,
  state: "open",
  inboxItemId: "inbox-1",
  answer: null,
  dismissed: false,
  ...overrides,
});

describe("budget-stop episode helpers", () => {
  it("clears an episode while preserving any existing answer and dismissal", () => {
    const open = episode();
    expect(endEpisode(open)).toEqual({ ...open, state: "cleared" });
    expect(open.state).toBe("open");

    const answered = episode({
      state: "kept",
      answer: { decision: "allow" },
      dismissed: false,
    });
    expect(endEpisode(answered)).toEqual({ ...answered, state: "cleared" });

    const dismissed = episode({
      state: "kept",
      answer: { decision: "raise", limitUsd: 25 },
      dismissed: true,
    });
    expect(endEpisode(dismissed)).toEqual({ ...dismissed, state: "cleared" });
  });

  it("turns an unanswered kept episode into a cleared, dismissed keep answer", () => {
    const kept = episode({ state: "kept", answer: null, dismissed: false });
    expect(endEpisode(kept)).toEqual({
      ...kept,
      state: "cleared",
      answer: { decision: "keep" },
      dismissed: true,
    });
  });

  it("builds keys from budget, period, timezone, and optional session", () => {
    const key = episodeKey("budget-1", "2026-11-01", "Asia/Kolkata", null);
    expect(key).toBe("budget-1\u00002026-11-01\u0000Asia/Kolkata\u0000");
    expect(episodeKey("budget-1", "2026-11-01", "Asia/Kolkata", "session-1")).toBe(
      "budget-1\u00002026-11-01\u0000Asia/Kolkata\u0000session-1",
    );
    expect(keyOf(episode({ sessionId: "session-1" }))).toBe(
      episodeKey("budget-1", "2026-11-01", "UTC", "session-1"),
    );
    expect(keyOf(episode({ sessionId: null }))).toBe(
      episodeKey("budget-1", "2026-11-01", "UTC", null),
    );
  });

  it("keeps field boundaries distinct when ids contain other punctuation", () => {
    expect(episodeKey("a:b", "c", "d", null)).not.toBe(episodeKey("a", "b:c", "d", null));
    expect(episodeKey("a|b", "c", "d", null)).not.toBe(episodeKey("a", "b|c", "d", null));
    expect(episodeKey("a:b", "c", "d", null)).toBe("a:b\u0000c\u0000d\u0000");
  });

  it("resolves raised, allowed, and kept answers", () => {
    expect(answerResolution({ decision: "raise", limitUsd: 12.5 })).toEqual({
      decision: "raise",
      limitUsd: 12.5,
    });
    expect(answerResolution({ decision: "allow" })).toEqual({ decision: "allow" });
    expect(answerResolution({ decision: "keep" })).toEqual({ decision: "keep" });
  });

  it("rounds to six decimal places, including negative values and half steps", () => {
    expect(round(0)).toBe(0);
    expect(round(0.0000004)).toBe(0);
    expect(round(0.0000005)).toBe(0.000001);
    expect(round(1.2345674)).toBe(1.234567);
    expect(round(1.2345675)).toBe(1.234568);
    expect(round(12.3456789)).toBe(12.345679);
    expect(round(-1.2345674)).toBe(-1.234567);
    expect(round(-1.2345676)).toBe(-1.234568);
  });
});

describe("usage ledger row mapping", () => {
  it("maps every ledger column reports need without adding computed fields", () => {
    const row: typeof usageLedger.$inferSelect = {
      sessionId: "session-1",
      turnId: "turn-1",
      threadId: "thread-1",
      projectId: "project-1",
      provider: "claude",
      connectionId: "connection-1",
      model: "claude-sonnet-4-5",
      role: "agent",
      source: "automation",
      automationId: "automation-1",
      teamId: "team-1",
      teamRunId: "run-1",
      teamRoleId: "planner",
      inputTokens: 11,
      outputTokens: 12,
      cacheReadTokens: 13,
      cacheWriteTokens: 14,
      reasoningTokens: 15,
      reportedCostUsd: 0.125,
      ts: "2026-11-10T09:59:00.000Z",
      updatedAt: "2026-11-10T10:00:00.000Z",
    };

    const mapped = toLedgerRow(row);
    expect(mapped).toEqual({
      sessionId: "session-1",
      turnId: "turn-1",
      projectId: "project-1",
      provider: "claude",
      connectionId: "connection-1",
      model: "claude-sonnet-4-5",
      role: "agent",
      source: "automation",
      automationId: "automation-1",
      teamId: "team-1",
      teamRunId: "run-1",
      teamRoleId: "planner",
      inputTokens: 11,
      outputTokens: 12,
      cacheReadTokens: 13,
      cacheWriteTokens: 14,
      reasoningTokens: 15,
      reportedCostUsd: 0.125,
      ts: "2026-11-10T09:59:00.000Z",
    });
    expect(Object.keys(mapped).sort()).toEqual(
      [
        "automationId",
        "cacheReadTokens",
        "cacheWriteTokens",
        "connectionId",
        "inputTokens",
        "model",
        "outputTokens",
        "projectId",
        "provider",
        "reasoningTokens",
        "reportedCostUsd",
        "role",
        "sessionId",
        "source",
        "teamId",
        "teamRoleId",
        "teamRunId",
        "ts",
        "turnId",
      ].sort(),
    );
  });

  it("preserves nullable attribution and cost columns", () => {
    const row: typeof usageLedger.$inferSelect = {
      sessionId: "session-2",
      turnId: "turn-2",
      threadId: "thread-2",
      projectId: null,
      provider: "codex",
      connectionId: null,
      model: "gpt-5",
      role: "orchestrator",
      source: "user",
      automationId: null,
      teamId: null,
      teamRunId: null,
      teamRoleId: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      reportedCostUsd: null,
      ts: NOW,
      updatedAt: NOW,
    };
    expect(toLedgerRow(row)).toMatchObject({
      projectId: null,
      connectionId: null,
      automationId: null,
      teamId: null,
      teamRunId: null,
      teamRoleId: null,
      reportedCostUsd: null,
    });
  });
});
