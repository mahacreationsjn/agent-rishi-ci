import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../src/agent-events";
import { DeltaRedactor, openPrefixLength } from "../src/redact-values";

const KEY = "sk-live-0123456789abcdef";
const TEXT = `before ${KEY} after sk-tests and s`;
const base = { threadId: "root", turnId: "u1", itemId: "i1" };

/** `TEXT` streamed in pieces of `sizes` (repeating), then the turn's end. */
function stream(sizes: number[]): AgentEvent[] {
  const events: AgentEvent[] = [];
  for (let at = 0, n = 0; at < TEXT.length; n++) {
    const size = sizes[n % sizes.length] ?? 1;
    events.push({
      type: "item.delta",
      ...base,
      delta: { type: "text", text: TEXT.slice(at, at + size) },
    });
    at += size;
  }
  events.push({ type: "turn.completed", threadId: "root", turnId: "u1" });
  return events;
}

/** The text the deltas `out` append, in order. */
const joined = (out: AgentEvent[]) =>
  out.map((e) => (e.type === "item.delta" && e.delta.type === "text" ? e.delta.text : "")).join("");

describe("hiding a value in streamed deltas", () => {
  it("never lets a value through, however it is split, and keeps the rest of the text", () => {
    const expected = TEXT.replace(KEY, "[redacted]");
    const splits = [[1], [2], [3], [1, 2], [3, 1, 2], [5], [7, 1], [KEY.length]];
    for (let at = 1; at < TEXT.length; at++) splits.push([at, TEXT.length]);
    for (const sizes of splits) {
      const redactor = new DeltaRedactor([KEY]);
      const out = stream(sizes).flatMap((e) => redactor.push(e));
      expect(joined(out), `split ${sizes.join(",")}`).toBe(expected);
      for (const e of out) expect(JSON.stringify(e)).not.toContain(KEY.slice(0, 8));
      // The turn's end still goes out, after what was held.
      expect(out.at(-1)?.type).toBe("turn.completed");
    }
  });

  it("drops what it held for an item whose final text arrives, which is hidden whole", () => {
    const redactor = new DeltaRedactor([KEY]);
    const held = redactor.push({
      type: "item.delta",
      ...base,
      delta: { type: "text", text: `x ${KEY.slice(0, 6)}` },
    });
    expect(joined(held)).toBe("x ");
    const done = redactor.push({
      type: "item.completed",
      ...base,
      item: { id: "i1", type: "assistant_message", text: `x ${KEY}`, status: "completed" },
    } as unknown as AgentEvent);
    expect(done).toHaveLength(1);
    expect(JSON.stringify(done)).not.toContain(KEY);
    // Nothing left to flush at the turn's end.
    expect(redactor.push({ type: "turn.completed", threadId: "root", turnId: "u1" })).toHaveLength(
      1,
    );
  });

  it("holds only an end that could still begin a value", () => {
    expect(openPrefixLength("plain text", [KEY])).toBe(0);
    expect(openPrefixLength("ends in sk-li", [KEY])).toBe(5);
    expect(openPrefixLength("ends in s", [KEY])).toBe(1);
    // The whole value is not a prefix still open: it is hidden, not held.
    expect(openPrefixLength(KEY, [KEY])).toBe(0);
  });

  it("keeps tool output's stdout and stderr in the order they came", () => {
    const redactor = new DeltaRedactor([KEY]);
    const out = (["stdout", "stderr", "stdout"] as const).flatMap((stream, n) =>
      redactor.push({
        type: "item.delta",
        ...base,
        delta: { type: "tool_output", stream, text: ["s", "!", "x"][n] ?? "" },
      }),
    );
    const text = out.map((e) =>
      e.type === "item.delta" && e.delta.type === "tool_output" ? e.delta.text : "",
    );
    expect(text.join("")).toBe("s!x");
  });

  it("hides a value used as a property name, as in a tool's JSON input", () => {
    const redactor = new DeltaRedactor([KEY]);
    const [event] = redactor.push({
      type: "item.completed",
      ...base,
      item: { id: "i1", type: "tool_call", input: { [KEY]: "v" }, status: "completed" },
    } as unknown as AgentEvent);
    expect(JSON.stringify(event)).not.toContain(KEY);
    expect(JSON.stringify(event)).toContain('"[redacted]":"v"');
  });
});
