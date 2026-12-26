import { describe, expect, it } from "vitest";
import { type AgentEvent, DeltaRedactor, REDACTED, StreamTails, withEscapes } from "../src";

const KEY = "sk-live-0123456789abcdef";

describe("a value in a stream whose pieces are stored as they come", () => {
  const send = (text: string, size: number) => {
    const tails = new StreamTails();
    const out: string[] = [];
    for (let at = 0; at < text.length; at += size)
      out.push(tails.hide("s", text.slice(at, at + size), [KEY]));
    return out.join("");
  };

  it("is never there to be put together again, however small the pieces", () => {
    for (let size = 1; size <= KEY.length + 3; size++) {
      const shown = send(`before ${KEY} after`, size);
      // At most the first characters, sent before anyone could know what they begin.
      expect(shown, `pieces of ${size}`).not.toContain(KEY.slice(0, 7));
      expect(shown).not.toContain(KEY.slice(-6));
      expect(shown.startsWith("before ")).toBe(true);
      expect(shown.endsWith(" after")).toBe(true);
    }
  });

  it("leaves other text, and other streams, alone", () => {
    const text = "sk-tests pass, sk-li is no key";
    expect(send("the skies are clear", 2)).toBe("the skies are clear");
    const tails = new StreamTails();
    tails.hide("a", KEY.slice(0, 10), [KEY]);
    expect(tails.hide("b", KEY.slice(10, 13), [KEY])).toBe(KEY.slice(10, 13));
    expect(new StreamTails().hide("s", text, [])).toBe(text);
  });
});

describe("a value inside JSON text", () => {
  const value = 'pa"ss\\wörd\n/x1';

  it("is hidden as JSON writes it", () => {
    const forms = withEscapes([value]);
    expect(forms[0]?.length).toBeGreaterThanOrEqual(value.length);
    const redactor = new DeltaRedactor([value]);
    const partialJson = JSON.stringify({ command: `login ${value}` });
    const delta = (text: string): AgentEvent =>
      ({
        type: "item.delta",
        threadId: "root",
        turnId: "u1",
        itemId: "i1",
        delta: { type: "tool_input", partialJson: text },
      }) as AgentEvent;
    const out = [...partialJson].flatMap((c) => redactor.push(delta(c)));
    const shown = out
      .map((e) => (e as unknown as { delta: { partialJson: string } }).delta.partialJson)
      .join("");
    expect(shown).toBe(`{"command":"login ${REDACTED}"}`);
    // Also as writers do that escape every character beyond ASCII, or the slash.
    const ascii = JSON.stringify(value).slice(1, -1).replace("ö", "\\u00f6");
    expect(forms).toContain(ascii);
    expect(forms).toContain(JSON.stringify(value).slice(1, -1).replace("/", "\\/"));
  });

  it("adds nothing for a value JSON writes as it is", () => {
    expect(withEscapes([KEY])).toEqual([KEY]);
  });
});
