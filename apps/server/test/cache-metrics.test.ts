import type { ModelPrice } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { totalsOf } from "../src/services/usage/aggregate";
import { classifyCacheSupport, rowCacheSavingsUsd } from "../src/services/usage/cache-metrics";

describe("Prompt cache metrics and savings calculation (M1/M2)", () => {
  const sampleRow = (over: Partial<Parameters<typeof totalsOf>[0][number]> = {}) => ({
    sessionId: "s1",
    turnId: "t1",
    projectId: null,
    provider: "claude",
    connectionId: "",
    model: "claude-sonnet-5-5",
    role: "agent" as const,
    source: "user" as const,
    automationId: null,
    teamId: null,
    teamRunId: null,
    teamRoleId: null,
    ts: "2026-12-01T10:00:00.000Z",
    day: "2026-12-01",
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cacheReadTokens: 2_000_000,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    reportedCostUsd: 0.5,
    costUsd: 0.5,
    costSource: "reported" as const,
    ...over,
  });

  it("classifies cache support honestly per provider and pricing", () => {
    expect(classifyCacheSupport("fake", "fake-1")).toBe("unsupported");
    expect(classifyCacheSupport("claude", "claude-sonnet-5-5")).toBe("supported_discounted");
    expect(classifyCacheSupport("gemini", "gemini-4-hydrogen")).toBe("implicit_zero_write");
    expect(classifyCacheSupport("opencode", "sarvam-105b")).toBe("unverified_or_unpriced");
  });

  it("computes net cache savings for discounted models and returns null for unpriced/unsupported", () => {
    // claude-sonnet-5-5: input $2/M, cacheRead $0.10/M -> saves $1.90/M * 2M = $3.80
    expect(rowCacheSavingsUsd(sampleRow())).toBeCloseTo(3.8, 5);
    // sarvam-105b unpriced -> null (never claims fake savings)
    expect(
      rowCacheSavingsUsd(sampleRow({ provider: "opencode", model: "sarvam-105b" })),
    ).toBeNull();
    // Custom ModelPrice override enables sarvam calculation explicitly
    const override: ModelPrice[] = [
      {
        provider: "opencode",
        model: "sarvam-105b",
        label: "Sarvam 105B",
        inputPerMTok: 1.0,
        outputPerMTok: 2.0,
        cacheReadPerMTok: 0.5,
        cacheWritePerMTok: 1.0,
        asOf: "2026-12-10",
      },
    ];
    expect(
      totalsOf([sampleRow({ provider: "opencode", model: "sarvam-105b" })], override)
        .cacheSavingsUsd,
    ).toBeCloseTo(1.0, 5);
  });
});
