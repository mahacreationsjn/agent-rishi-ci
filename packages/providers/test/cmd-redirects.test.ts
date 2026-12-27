import { describe, expect, it } from "vitest";
import { classifyCommand } from "../src/policy/risk";
import { cmdLine } from "../src/policy/shell-readings";

const win = { cwd: "C:\\work\\project", platform: "win32" as const };
const risky = (command: string, shell?: "posix" | "powershell" | "cmd") =>
  classifyCommand(command, { ...win, ...(shell ? { shell } : {}) }).risky;

/** On Windows an agent CLI may run a line in bash, PowerShell or cmd: it is judged as each. */
describe("where cmd ends a redirect's file", () => {
  it("asks nothing about output thrown away before a `;`", () => {
    for (const command of [
      "ls a 2>/dev/null; ls b",
      'command -v node; ls "/c/Program Files/nodejs" 2>/dev/null; echo done',
      "git status 2> /dev/null;git log",
    ]) {
      expect(risky(command), command).toBe(false);
    }
  });

  it("still asks where a line writes outside the worktree", () => {
    for (const command of [
      "echo x > C:/other/o.txt;y",
      "echo x >C:\\other\\o.txt,y",
      "echo x > ;C:\\other\\o.txt",
      "echo a 2>/dev/null; echo x > C:/other/o.txt",
      "echo a 2>/dev/null\necho x > C:/other/o.txt",
    ]) {
      expect(risky(command), command).toBe(true);
      expect(risky(command, "cmd"), `cmd: ${command}`).toBe(true);
    }
  });

  it("reads the rest of the line as before", () => {
    expect(cmdLine("dir 2>nul;x & del a")).toBe("dir 2>nul x & del a");
    expect(cmdLine("dir 2>&1 & del a")).toBe("dir 2>&1 & del a");
  });
});
