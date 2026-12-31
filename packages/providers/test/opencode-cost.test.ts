import { describe, expect, it } from "vitest";
import { modelInfoFromOpenCode } from "../src/opencode/models";
import type { OcModel } from "../src/opencode/protocol";

const oc = (over: Partial<OcModel> & Pick<OcModel, "id">): OcModel => ({
  providerID: "gw",
  name: over.id,
  ...over,
});

describe("OpenCode model cost metadata", () => {
  it("reports cost strictly from basePrice and never from model names", () => {
    // Named "paid" but costs 0 -> free
    expect(
      modelInfoFromOpenCode(
        oc({ id: "pro-paid-model", cost: [{ input: 0, output: 0 }] }),
        "Gateway",
      ).cost,
    ).toBe("free");

    // Named "free" but costs > 0 -> paid
    expect(
      modelInfoFromOpenCode(
        oc({ id: "free-tier-model", cost: [{ input: 0.5, output: 1.5 }] }),
        "Gateway",
      ).cost,
    ).toBe("paid");

    // Unpriced -> omitted (unknown)
    expect(modelInfoFromOpenCode(oc({ id: "mystery-model" }), "Gateway").cost).toBeUndefined();

    // Tiered-only pricing (no untiered base entry) -> omitted (unknown, fail-safe)
    expect(
      modelInfoFromOpenCode(
        oc({
          id: "tiered-only",
          cost: [{ tier: { type: "context", size: 100_000 }, input: 2, output: 4 }],
        }),
        "Gateway",
      ).cost,
    ).toBeUndefined();
  });
});
