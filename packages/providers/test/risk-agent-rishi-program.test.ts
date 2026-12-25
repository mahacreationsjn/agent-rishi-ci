import { describe, expect, it } from "vitest";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

const posix: RiskContext = {
  cwd: "/work/repo",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
};
const win: RiskContext = {
  cwd: "C:\\work\\repo",
  platform: "win32",
  home: "C:\\Users\\me",
  tempRoots: ["C:\\Users\\me\\AppData\\Local\\Temp"],
};

describe("Agent Rishi's own program", () => {
  it("asks at every level: it prints the install token and changes how the server is reached", () => {
    for (const command of [
      "agent-rishi --no-open",
      "agent-rishi",
      "agent-rishi network on",
      "sudo agent-rishi password --generate",
      "echo $(agent-rishi --no-open)",
      "/usr/local/bin/agent-rishi --no-open | tail -1",
      "npx agent-rishi --no-open",
      "npx -y agent-rishi@latest --no-open",
      "pnpm dlx agent-rishi",
    ])
      expect(classifyCommand(command, posix), command).toMatchObject({
        risky: true,
        action: "secrets",
        agentRishi: true,
      });
    for (const command of ["agent-rishi.cmd --no-open", "& agent-rishi.ps1 --no-open"])
      expect(classifyCommand(command, win), command).toMatchObject({ agentRishi: true });
  });

  it("asks nothing for its version, its help, or work on its own source", () => {
    for (const command of [
      "agent-rishi --version",
      "agent-rishi --help",
      "pnpm --filter agent-rishi test",
      "pnpm install agent-rishi --lockfile-only --offline",
      "echo agent-rishi",
      "cd apps/agent-rishi && pnpm test",
    ])
      expect(classifyCommand(command, posix), command).not.toMatchObject({ agentRishi: true });
  });
});
