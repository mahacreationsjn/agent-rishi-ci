import { describe, expect, it } from "vitest";
import { TurnUsage } from "../src/opencode/usage";

describe("OpenCode TurnUsage token normalization", () => {
  it("keeps exclusive input tokens unchanged when within contextWindow", () => {
    const usage = new TurnUsage(128_000);
    usage.add(
      {
        input: 2_000,
        output: 100,
        reasoning: 50,
        cache: { read: 10_000, write: 0 },
      },
      undefined,
    );
    expect(usage.snapshot()).toMatchObject({
      inputTokens: 2_000,
      cachedInputTokens: 10_000,
      outputTokens: 150,
      contextTokens: 12_150,
    });
  });

  it("normalizes inclusive input when a single step exceeds contextWindow", () => {
    const usage = new TurnUsage(16_384);
    usage.add(
      {
        input: 16_000,
        output: 300,
        reasoning: 100,
        cache: { read: 12_000, write: 0 },
      },
      undefined,
    );
    expect(usage.snapshot()).toMatchObject({
      inputTokens: 4_000,
      cachedInputTokens: 12_000,
      outputTokens: 400,
      contextTokens: 16_400,
    });
  });
});
