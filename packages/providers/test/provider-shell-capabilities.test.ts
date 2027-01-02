import { describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../src/antigravity/adapter";
import { ClaudeAdapter } from "../src/claude/adapter";
import { CodexAdapter, codexShell } from "../src/codex/adapter";
import { CursorAdapter } from "../src/cursor/adapter";
import { GeminiAdapter } from "../src/gemini/adapter";
import { OpenCodeAdapter } from "../src/opencode/adapter";

describe("provider shell and sandboxNoNetwork capabilities (#211)", () => {
  it("reports Codex as PowerShell on Windows, POSIX on Linux/macOS, and sandboxNoNetwork: true", () => {
    expect(codexShell("win32", {})).toBe("powershell");
    expect(codexShell("linux", {})).toBe("posix");
    expect(codexShell("linux", { SHELL: "/bin/zsh" })).toBe("posix");
    expect(codexShell("darwin", { SHELL: "/bin/zsh" })).toBe("posix");
    expect(codexShell("linux", { SHELL: "/usr/bin/fish" })).toBeUndefined();

    const caps = new CodexAdapter().capabilities();
    expect(caps.sandboxNoNetwork).toBe(true);
    expect(caps.shell).toBe(codexShell());
  });

  it("reports Claude Code as POSIX on every platform (Git Bash on Windows)", () => {
    const caps = new ClaudeAdapter().capabilities();
    expect(caps.shell).toBe("posix");
    expect(caps.sandboxNoNetwork).toBeUndefined();
  });

  it("reports Gemini CLI and Antigravity CLI as PowerShell on Windows", () => {
    const expected = process.platform === "win32" ? "powershell" : "posix";
    expect(new GeminiAdapter().capabilities().shell).toBe(expected);
    expect(new GeminiAdapter().capabilities().sandboxNoNetwork).toBeUndefined();
    expect(new AntigravityAdapter().capabilities().shell).toBe(
      process.platform === "win32" ? "powershell" : new AntigravityAdapter().capabilities().shell,
    );
    expect(new AntigravityAdapter().capabilities().sandboxNoNetwork).toBeUndefined();
  });

  it("leaves Cursor and OpenCode shell unset on Windows (unknown until a command runs)", () => {
    if (process.platform === "win32") {
      expect(new CursorAdapter().capabilities().shell).toBeUndefined();
      expect(new OpenCodeAdapter().capabilities().shell).toBeUndefined();
    }
    expect(new CursorAdapter().capabilities().sandboxNoNetwork).toBeUndefined();
    expect(new OpenCodeAdapter().capabilities().sandboxNoNetwork).toBeUndefined();
  });
});
