import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "../src/mcp/registry";
import { generateImage } from "../src/mcp/tools/generate-image";

afterEach(() => vi.useRealTimers());

describe("tools that take long on purpose", () => {
  it("aren't cut off by a deadline they didn't ask for", async () => {
    vi.useFakeTimers();
    const services = {
      sessionRepo: { find: () => undefined },
      images: {
        availableNow: () => true,
        generate: () =>
          new Promise((resolve) =>
            setTimeout(
              () => resolve({ images: [{ path: "a.png" }], engine: "codex", model: null }),
              9 * 60_000,
            ),
          ),
      },
    };
    const registry = new ToolRegistry([generateImage as never], services as never);
    const call = registry.call(
      "generate_image",
      { prompt: "a lamp", share: false },
      {
        role: "agent",
        caller: "mcp",
        signal: new AbortController().signal,
        projectId: "p1",
        sessionId: "s1",
      },
    );
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    const result = await call;
    expect(result.isError).toBe(false);
    expect(result.text).toContain("a.png");
  });
});
