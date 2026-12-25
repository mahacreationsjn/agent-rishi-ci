import { expect } from "vitest";
import { levelAllows } from "../../src/codex/policy";
import { classifyCommand, type RiskContext } from "../../src/policy/risk";

/** Contexts and shorthands for tests of the risk classifier: which levels ask about a command. */

export const posix: RiskContext = {
  cwd: "/work/repo",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
  shell: "posix",
  agentRishiHome: "/home/me/.agent-rishi",
  ownBranch: "agent-rishi/fix",
  currentBranch: () => "agent-rishi/fix",
  env: {},
};
const windows: RiskContext = {
  cwd: "C:\\work\\repo",
  platform: "win32",
  home: "C:\\Users\\me",
  tempRoots: ["C:\\Users\\me\\AppData\\Local\\Temp"],
  agentRishiHome: "C:\\Users\\me\\.agent-rishi",
  ownBranch: "agent-rishi/fix",
  currentBranch: () => "agent-rishi/fix",
  env: {},
};
export const powershell: RiskContext = { ...windows, shell: "powershell" };
export const gitBash: RiskContext = { ...windows, shell: "posix" };
/** A provider that doesn't say which shell runs a command. */
export const unknownShell: RiskContext = { ...windows, shell: "auto" };
export const unknownPosix: RiskContext = { ...posix, shell: "auto" };

/** `auto/full`: which of the two levels ask about `command`. */
export function levels(command: string, ctx: RiskContext): string {
  const risk = classifyCommand(command, ctx);
  return `${levelAllows("auto", risk) ? "-" : "auto"}/${levelAllows("full", risk) ? "-" : "full"}`;
}

const all = (want: string) => (ctx: RiskContext, commands: string[]) => {
  const wrong = commands.filter((command) => levels(command, ctx) !== want);
  expect(wrong.map((command) => `${command} is ${levels(command, ctx)}`)).toEqual([]);
};
/** Both levels ask. */
export const asksAtBoth = all("auto/full");
/** Only Auto asks. */
export const asksAtAuto = all("auto/-");
/** Neither level asks. */
export const neverAsks = all("-/-");
