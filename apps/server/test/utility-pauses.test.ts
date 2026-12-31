import { describe, expect, it } from "vitest";
import { UtilityPauses } from "../src/services/utility-pauses";

describe("utility pauses", () => {
  it("pauses on the second consecutive failure for ten minutes", () => {
    let now = 1_000;
    const pauses = new UtilityPauses(() => now);

    expect(pauses.failed("claude", "haiku")).toBeNull();
    expect(pauses.paused("claude", "haiku")).toBe(false);

    expect(pauses.failed("claude", "haiku")).toBe(10);
    expect(pauses.paused("claude", "haiku")).toBe(true);

    now += 10 * 60_000 - 1;
    expect(pauses.paused("claude", "haiku")).toBe(true);

    now += 1;
    expect(pauses.paused("claude", "haiku")).toBe(false);
    expect(pauses.failed("claude", "haiku")).toBe(10);
  });

  it("keeps different providers and models independent, including an omitted model", () => {
    const now = 5_000;
    const pauses = new UtilityPauses(() => now);

    pauses.failed("claude", "haiku");
    expect(pauses.failed("claude", undefined)).toBeNull();
    expect(pauses.failed("codex", undefined)).toBeNull();
    expect(pauses.failed("claude", "sonnet")).toBeNull();

    expect(pauses.failed("claude", undefined)).toBe(10);
    expect(pauses.paused("claude", undefined)).toBe(true);
    expect(pauses.paused("claude", "haiku")).toBe(false);
    expect(pauses.paused("claude", "sonnet")).toBe(false);
    expect(pauses.paused("codex", undefined)).toBe(false);

    expect(pauses.failed("codex", undefined)).toBe(10);
    expect(pauses.paused("codex", undefined)).toBe(true);
    expect(pauses.paused("claude", undefined)).toBe(true);
  });

  it("resets the failure count after a success", () => {
    const now = 10_000;
    const pauses = new UtilityPauses(() => now);

    expect(pauses.failed("claude", "haiku")).toBeNull();
    pauses.worked("claude", "haiku");
    expect(pauses.failed("claude", "haiku")).toBeNull();
    expect(pauses.paused("claude", "haiku")).toBe(false);
    expect(pauses.failed("claude", "haiku")).toBe(10);

    pauses.worked("claude", "haiku");
    expect(pauses.paused("claude", "haiku")).toBe(false);
    expect(pauses.failed("claude", "haiku")).toBeNull();
  });
});
