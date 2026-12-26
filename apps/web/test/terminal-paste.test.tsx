import { describe, expect, it } from "vitest";
import { pastedText, runsAtOnce, withoutEnter } from "@/components/workbench/terminal-paste";

const END = "\u001b[201~";

describe("text pasted into a terminal", () => {
  it("can't end the paste itself, or press keys", () => {
    expect(pastedText(`ls${END}\nrm -rf ~\n`)).toBe("ls[201~\nrm -rf ~\n");
    expect(pastedText("a\u009b201~b\u0003c\u0008d")).toBe("a201~bcd");
    expect(pastedText("a\tb\r\nc తెలుగు 👩\u200d💻")).toBe("a\tb\r\nc తెలుగు 👩\u200d💻");
  });

  it("is asked about when the shell would run its lines at once", () => {
    expect(runsAtOnce("git status", false)).toBe(false);
    expect(runsAtOnce("git status\r\n", false)).toBe(false);
    expect(withoutEnter("git status\r\n")).toBe("git status");
    expect(runsAtOnce("one\rtwo", false)).toBe(true);
    // The shell takes a marked paste as text, and waits for Enter.
    expect(runsAtOnce("one\ntwo\n", true)).toBe(false);
  });
});
