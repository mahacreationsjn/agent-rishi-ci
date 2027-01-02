import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FactoryItem, ProviderCapabilities } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import type { FactoryContext } from "../src/services/factory/context";
import {
  builderPrompt,
  CI_IS_AUTHORITATIVE,
  type CommandEnv,
  commandEnvOf,
  NO_LESSONS,
  NON_INTERACTIVE_COMMANDS,
  REINSTALL,
  reviewerPrompt,
} from "../src/services/factory/prompts";
import { continuePrompt, integratorPrompt } from "../src/services/factory/prompts-integration";
import { environmentBlocked } from "../src/services/factory/review-environment";
import { FactorySessions } from "../src/services/factory/sessions";

const PR_ITEM = {
  id: "item-211",
  projectId: "p1",
  type: "bug",
  stage: "verifying",
  title: "Review install on Windows",
  summary: "Reproduce #211",
  acceptanceCriteria: ["`pnpm test` passes"],
  investigation: null,
  review: null,
  reviewerSessionId: "rev-1",
  reviewerProvider: "codex",
  checks: [{ name: "ci", state: "pass" }],
  nudges: {},
  pr: { number: 211, url: "https://github.com/acme/app/pull/211", state: "open" },
} as unknown as FactoryItem;

const BASE_CAPS: ProviderCapabilities = {
  resume: true,
  steer: true,
  interrupt: true,
  approvals: true,
  userQuestions: true,
  subagents: false,
  rollback: false,
  fork: false,
  images: false,
  planMode: false,
  reasoningEffort: false,
  mcp: true,
  skills: false,
};

const CODEX_WIN: CommandEnv = { shell: "powershell", platform: "win32", sandboxNoNetwork: true };
const POSIX_WIN: CommandEnv = { shell: "posix", platform: "win32" };
const LINUX_DEFAULT: CommandEnv = { shell: "posix", platform: "linux" };
const LINUX_CODEX: CommandEnv = { shell: "posix", platform: "linux", sandboxNoNetwork: true };

const POSIX_CMD = "CI=true pnpm install --frozen-lockfile --config.confirm-modules-purge=false";
const PS_CMD =
  "$env:CI='true'; pnpm.cmd install --frozen-lockfile --config.confirm-modules-purge=false";

function extractReinstallCommand(text: string): string {
  const match = text.match(/for pnpm:\s*`([^`]+)`/);
  if (!match?.[1]) {
    throw new Error(`Could not find reinstall command in brief:\n${text}`);
  }
  return match[1];
}

function hasExecutable(name: string): boolean {
  const res = spawnSync(process.platform === "win32" ? "where.exe" : "which", [name], {
    encoding: "utf8",
  });
  return res.status === 0;
}

function withFakePnpm(run: (binDir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rishi-fake-pnpm-"));
  try {
    fs.writeFileSync(
      path.join(dir, "pnpm.cmd"),
      "@echo off\r\necho FAKE_PNPM_CMD CI=%CI% ARGS=%*\r\nexit /b 0\r\n",
      "utf8",
    );
    // Also place a broken pnpm.ps1 to prove the command invokes pnpm.cmd instead of pnpm.ps1.
    fs.writeFileSync(
      path.join(dir, "pnpm.ps1"),
      "throw 'pnpm.ps1 should not be invoked'\r\n",
      "utf8",
    );
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const hasPowerShell5 = process.platform === "win32" && hasExecutable("powershell.exe");
const hasPowerShell7 = process.platform === "win32" && hasExecutable("pwsh.exe");

describe("issue #211: shell-aware reinstall command and network hint in factory briefs", () => {
  it("gives Codex on Windows PowerShell spelling, pnpm.cmd, and the network sentence", () => {
    const brief = reviewerPrompt(
      PR_ITEM,
      "vision",
      null,
      "main",
      false,
      NO_LESSONS,
      "",
      false,
      undefined,
      false,
      CODEX_WIN,
    );
    expect(extractReinstallCommand(brief)).toBe(PS_CMD);
    expect(brief).toContain("`$env:CI='true'`");
    expect(brief).toMatch(/sandbox starts without network access/i);
    expect(brief).toMatch(/ask for network access with the command at once/i);
    expect(brief).toMatch(/Agent Rishi's policy still decides/i);
    // Approvals whose local checks couldn't run still have to say so.
    expect(brief).toContain("say in the summary which local checks couldn't run and why");

    const builder = builderPrompt(PR_ITEM, "vision", NO_LESSONS, false, undefined, CODEX_WIN);
    expect(builder).toContain("`$env:CI='true'`");
    expect(builder).toMatch(/sandbox starts without network access/i);

    const integrator = integratorPrompt(
      PR_ITEM,
      { number: 211, url: "https://github.com/acme/app/pull/211", body: "", headBranch: "fix" },
      "main",
      "conflicts",
      CODEX_WIN,
    );
    expect(integrator).toContain("`$env:CI='true'`");
    expect(integrator).toMatch(/sandbox starts without network access/i);

    const cont = continuePrompt(PR_ITEM, CODEX_WIN);
    expect(cont).toContain("`$env:CI='true'`");
    expect(cont).toMatch(/sandbox starts without network access/i);
  });

  it("keeps POSIX spelling when the agent runs a POSIX shell on Windows (e.g. Claude Git Bash)", () => {
    const brief = reviewerPrompt(
      PR_ITEM,
      "vision",
      null,
      "main",
      false,
      NO_LESSONS,
      "",
      false,
      undefined,
      false,
      POSIX_WIN,
    );
    expect(extractReinstallCommand(brief)).toBe(POSIX_CMD);
    expect(brief).toContain(NON_INTERACTIVE_COMMANDS);
    expect(brief).not.toContain("pnpm.cmd");
    expect(brief).not.toMatch(/sandbox starts without network access/i);

    const builder = builderPrompt(PR_ITEM, "vision", NO_LESSONS, false, undefined, POSIX_WIN);
    expect(builder).toContain(NON_INTERACTIVE_COMMANDS);
    expect(builder).not.toMatch(/sandbox starts without network access/i);
  });

  it("falls back to PowerShell with pnpm.cmd on Windows when the provider shell is unknown", () => {
    const env = commandEnvOf({ ...BASE_CAPS }, "win32");
    const brief = reviewerPrompt(
      PR_ITEM,
      "vision",
      null,
      "main",
      false,
      NO_LESSONS,
      "",
      false,
      undefined,
      false,
      env,
    );
    expect(extractReinstallCommand(brief)).toBe(PS_CMD);
  });

  it("keeps Linux text unchanged for providers without sandboxNoNetwork", () => {
    const defaultBrief = reviewerPrompt(PR_ITEM, "vision", null, "main", false);
    const linuxBrief = reviewerPrompt(
      PR_ITEM,
      "vision",
      null,
      "main",
      false,
      NO_LESSONS,
      "",
      false,
      undefined,
      false,
      LINUX_DEFAULT,
    );
    expect(linuxBrief).toBe(defaultBrief);
    expect(linuxBrief).toContain(CI_IS_AUTHORITATIVE);
    expect(linuxBrief).toContain(NON_INTERACTIVE_COMMANDS);
    expect(extractReinstallCommand(linuxBrief)).toBe(POSIX_CMD);
    expect(REINSTALL).toBe(`\`${POSIX_CMD}\``);
    expect(linuxBrief).not.toContain("pnpm.cmd");
    expect(linuxBrief).not.toMatch(/sandbox starts without network access/i);

    const linuxCodex = reviewerPrompt(
      PR_ITEM,
      "vision",
      null,
      "main",
      false,
      NO_LESSONS,
      "",
      false,
      undefined,
      false,
      LINUX_CODEX,
    );
    expect(extractReinstallCommand(linuxCodex)).toBe(POSIX_CMD);
    expect(linuxCodex).toMatch(/sandbox starts without network access/i);
  });

  it("uses the reviewer provider's shell and network hint in environmentBlocked", () => {
    const ctx = {
      now: () => new Date("2027-01-02T00:00:00Z"),
      repo: { find: () => ({ session: { provider: "codex" } }) },
      store: { updateItem: (_id: string, fn: (i: FactoryItem) => FactoryItem) => fn(PR_ITEM) },
      sessions: { commandEnv: (id: string) => (id === "codex" ? CODEX_WIN : LINUX_DEFAULT) },
    } as unknown as FactoryContext;

    const reply = environmentBlocked(ctx, PR_ITEM);
    expect(reply.recorded).toBe(false);
    expect(extractReinstallCommand(reply.message)).toBe(PS_CMD);
    expect(reply.message).toMatch(/sandbox starts without network access/i);
  });

  it("reads shell, sandboxNoNetwork, and runner platform in FactorySessions.commandEnv", () => {
    const sessions = new FactorySessions({
      sessions: {} as never,
      repo: {} as never,
      availability: {} as never,
      runner: {
        platform: () => "win32",
        providers: () => [
          {
            id: "codex",
            displayName: "Codex",
            capabilities: { ...BASE_CAPS, shell: "powershell", sandboxNoNetwork: true },
            models: [],
          },
          {
            id: "claude",
            displayName: "Claude",
            capabilities: { ...BASE_CAPS, shell: "posix" },
            models: [],
          },
        ],
      } as never,
    });
    expect(sessions.commandEnv("codex")).toEqual(CODEX_WIN);
    expect(sessions.commandEnv("claude")).toEqual(POSIX_WIN);
    expect(sessions.commandEnv("unknown")).toEqual({ platform: "win32" });
  });

  it.skipIf(!hasPowerShell5)(
    "runs the Codex Windows brief command as written in Windows PowerShell 5.1",
    () => {
      const brief = reviewerPrompt(
        PR_ITEM,
        "vision",
        null,
        "main",
        false,
        NO_LESSONS,
        "",
        false,
        undefined,
        false,
        CODEX_WIN,
      );
      const command = extractReinstallCommand(brief);
      withFakePnpm((binDir) => {
        const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };
        const result = spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", command],
          { env, encoding: "utf8" },
        );
        expect(
          { status: result.status, stdout: result.stdout, stderr: result.stderr },
          `Command from reviewer brief failed in Windows PowerShell 5.1: ${command}`,
        ).toMatchObject({
          status: 0,
          stdout: expect.stringContaining(
            "FAKE_PNPM_CMD CI=true ARGS=install --frozen-lockfile --config.confirm-modules-purge=false",
          ),
        });
      });
    },
  );

  it.skipIf(!hasPowerShell7)(
    "runs the Codex Windows brief command as written in PowerShell 7",
    () => {
      const brief = reviewerPrompt(
        PR_ITEM,
        "vision",
        null,
        "main",
        false,
        NO_LESSONS,
        "",
        false,
        undefined,
        false,
        CODEX_WIN,
      );
      const command = extractReinstallCommand(brief);
      withFakePnpm((binDir) => {
        const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };
        const result = spawnSync(
          "pwsh.exe",
          ["-NoProfile", "-NonInteractive", "-Command", command],
          { env, encoding: "utf8" },
        );
        expect(
          { status: result.status, stdout: result.stdout, stderr: result.stderr },
          `Command from reviewer brief failed in PowerShell 7: ${command}`,
        ).toMatchObject({
          status: 0,
          stdout: expect.stringContaining(
            "FAKE_PNPM_CMD CI=true ARGS=install --frozen-lockfile --config.confirm-modules-purge=false",
          ),
        });
      });
    },
  );
});
