import { describe, expect, it } from "vitest";
import { ToolMetricsSnapshot, ToolRetryPolicy } from "../src";

describe("tool reliability contracts", () => {
  it("parses ToolRetryPolicy defaults and enforces bounds", () => {
    // No deadline unless a tool sets one: some wait for a person or an image on purpose.
    expect(ToolRetryPolicy.parse({})).toEqual({
      maxRetries: 0,
      backoffMs: 250,
      retryOnTimeout: false,
    });
    expect(ToolRetryPolicy.safeParse({ timeoutMs: 10 }).success).toBe(false);
    expect(ToolRetryPolicy.safeParse({ maxRetries: 10 }).success).toBe(false);
  });

  it("validates ToolMetricsSnapshot", () => {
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
  });
});
