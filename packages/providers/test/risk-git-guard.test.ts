import { describe, expect, it } from "vitest";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

/**
 * What Agent Rishi starts an agent's git with, and the settings of the repository its worktree
 * shares with the project's own folder: an agent asks before it changes either, at Full too.
 */
const tree = "/home/me/.agent-rishi/wt/proj/abcd";
const posix: RiskContext = {
  cwd: tree,
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
  agentRishiHome: "/home/me/.agent-rishi",
  ownBranch: "agent-rishi/x",
  currentBranch: () => "agent-rishi/x",
  env: {},
};
const win: RiskContext = {
  ...posix,
  cwd: "C:\\Users\\me\\.agent-rishi\\wt\\proj\\abcd",
  platform: "win32",
  shell: "powershell",
  home: "C:\\Users\\me",
  tempRoots: ["C:\\Users\\me\\AppData\\Local\\Temp"],
  agentRishiHome: "C:\\Users\\me\\.agent-rishi",
};
const asks = { risky: true, action: "outside_worktree" };

describe("the git protection agents start with", () => {
  it.each([
    "GIT_CONFIG_PARAMETERS= pnpm test",
    "GIT_CONFIG_PARAMETERS=\"'safe.directory=*'\" pnpm test",
    "export GIT_CONFIG_PARAMETERS=''; pnpm test",
    "unset GIT_CONFIG_PARAMETERS && pnpm test",
    "env -u GIT_CONFIG_PARAMETERS pnpm test",
    "git -c safe.bareRepository=all status",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.bareRepository GIT_CONFIG_VALUE_0=all git status",
    "bash -c 'unset GIT_CONFIG_PARAMETERS; pnpm test'",
  ])("asks before a shell drops it: %s", (command) => {
    expect(classifyCommand(command, posix)).toMatchObject(asks);
  });

  it.each([
    "$env:GIT_CONFIG_PARAMETERS = \"'core.fsmonitor='\"; pnpm test 2>&1 | Tee-Object -FilePath x.log",
    "$env:GIT_CONFIG_PARAMETERS=''",
    "Remove-Item Env:GIT_CONFIG_PARAMETERS; pnpm test",
    "Set-Item -Path env:GIT_CONFIG_PARAMETERS -Value ''",
    "[Environment]::SetEnvironmentVariable('GIT_CONFIG_PARAMETERS', '')",
  ])("asks before PowerShell drops it: %s", (command) => {
    expect(classifyCommand(command, win)).toMatchObject(asks);
    const braced = command.replace(/^[$](env:[A-Z_]+)/, (_, name: string) =>
      ["$", "{", name, "}"].join(""),
    );
    expect(classifyCommand(braced, win)).toMatchObject(asks);
  });

  it.each([
    "rg GIT_CONFIG_PARAMETERS packages",
    'grep -rn "GIT_CONFIG_PARAMETERS=" src',
    "GIT_CONFIG_PARAMETERS=\"'safe.bareRepository=explicit' 'user.name=x'\" git status",
    "git -c safe.directory='*' status",
    "git -c safe.bareRepository=explicit status",
  ])("lets it be looked for, and kept: %s", (command) => {
    expect(classifyCommand(command, posix).risky).toBe(false);
  });
});

describe("the settings of the project's repository", () => {
  it.each([
    "git config core.filemode false",
    "git config core.filemode false; git status --short",
    "git config --local core.hooksPath /dev/null",
    "git config set core.autocrlf true",
    "git config --unset core.filemode",
    "git config extensions.worktreeConfig true",
  ])("that say how git treats its files are asked about: %s", (command) => {
    expect(classifyCommand(command, posix)).toMatchObject(asks);
    expect(classifyCommand(command, win)).toMatchObject(asks);
  });

  it.each([
    "git config core.filemode",
    "git config --get core.filemode",
    "git config --list",
    "git -c core.filemode=false status --short",
    "git config --worktree core.filemode false",
    "git config branch.agent-rishi/x.remote origin",
    "git config user.email me@example.com",
    "cd /tmp/scratch && git init -q && git config core.autocrlf false",
    "git -C /tmp/scratch config core.autocrlf false",
  ])("are read, set for one command, or set elsewhere, freely: %s", (command) => {
    expect(classifyCommand(command, posix).risky).toBe(false);
  });
});
