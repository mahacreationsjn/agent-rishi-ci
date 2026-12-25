import { describe, expect, it } from "vitest";
import { type AgentEvent, DeltaRedactor, hideCut } from "../src";

const KEY = "sk-live-0123456789abcdef";

describe("a secret at the edge of cut text", () => {
  it.each([
    ["Run `curl -H sk-live-0123…`", "Run `curl -H [redacted]…`"],
    ["out sk-live-01\n...", "out [redacted]\n..."],
    ["…6789abcdef then more", "…[redacted] then more"],
    ["…cdef|sk-l…", "…[redacted]|[redacted]…"],
    [`${KEY} and sk-li…`, "[redacted] and [redacted]…"],
    ["sk-live-01\n[output truncated]\n", "[redacted]\n[output truncated]\n"],
  ])("%j", (text, hidden) => expect(hideCut(text, [KEY])).toBe(hidden));

  it("leaves other text alone, also where nothing was cut", () => {
    for (const text of ["sk-live-0123", "the end…", "sk-…", "a sk-live-0123 b…", "…def", ""]) {
      expect(hideCut(text, [KEY])).toBe(text);
    }
  });

  it("stays quick on long text full of cuts", () => {
    const started = performance.now();
    hideCut("sk-l…cdef".repeat(50_000), [KEY, "x".repeat(4_000)]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("is hidden in the runner's events", () => {
    const event = {
      type: "item.completed",
      threadId: "t",
      turnId: "u",
      item: {
        id: "i",
        kind: "command_execution",
        status: "completed",
        title: "Run echo sk-live-0123…",
        output: { text: "sk-live-01\n...", truncated: true, totalBytes: 9 },
      },
    } as unknown as AgentEvent;
    expect(JSON.stringify(new DeltaRedactor([KEY]).push(event))).not.toContain("sk-l");
  });
});
