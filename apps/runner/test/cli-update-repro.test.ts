import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProviderCapabilities, ProviderStatus } from "@agent-rishi/contracts";
import {
  CLI_UPDATE_SPECS,
  classifyCliOwnership,
  type ProviderAdapter,
  ProviderRegistry,
} from "@agent-rishi/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateCliProvider } from "../src/cli-update";
import { CliUpdateGate } from "../src/cli-update-gate";

const CAPS: ProviderCapabilities = {
  resume: true,
  steer: false,
  interrupt: true,
  approvals: true,
  userQuestions: false,
  subagents: false,
  rollback: false,
  fork: false,
  images: false,
  planMode: false,
  reasoningEffort: false,
  mcp: true,
  skills: false,
};

function makeAdapter(
  id: string,
  state: { status: ProviderStatus; verifiedAt?: number },
): ProviderAdapter {
  return {
    id,
    displayName: "Codex",
    capabilities: () => CAPS,
    models: () => [],
    detect: async () => state.status,
    refreshModels: async () => undefined,
    verifiedAt: () => state.verifiedAt,
    openSession: async () => {
      throw new Error("not used");
    },
  };
}

function codexStatus(overrides: Partial<ProviderStatus> = {}): ProviderStatus {
  return {
    providerId: "codex",
    installed: true,
    version: "0.160.0",
    executablePath: "/home/user/.npm-global/lib/node_modules/@openai/codex/bin/codex.js",
    loggedIn: true,
    authMethod: "chatgpt",
    account: null,
    loginExpiresAt: null,
    supported: true,
    issues: [],
    checkedAt: "2026-12-31T09:00:00.000Z",
    ...overrides,
  };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Reads a file by its Windows path, on Linux and macOS too, where `\` is no separator. */
const readWindowsPath = (file: string) => readFileSync(file.replaceAll("\\", path.sep), "utf8");

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("issue #165 reproduction", () => {
  it("recognises Windows npm .cmd shim for OpenCode from neighbouring package.json", () => {
    const prefix = makeTempDir("ar-repro-opencode-npm-");
    const shimPath = path.join(prefix, "opencode.cmd");
    const pkgDir = path.join(prefix, "node_modules", "@opencode", "cli");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      shimPath,
      '@echo off\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe" %*\r\n',
    );
    writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@opencode/cli", version: "1.0.0" }),
    );

    const res = classifyCliOwnership(CLI_UPDATE_SPECS.opencode, shimPath, {
      platform: "win32",
      readFile: readWindowsPath,
      home: "C:\\Users\\me",
      realpath: (p) => p,
      isWritable: () => true,
    });

    expect(res.ownership).toBe("user");
    expect(res.method).toBe("npm");
    expect(res.canRollback).toBe(true);
  });

  it("recognises Antigravity CLI installed under %LOCALAPPDATA%\\agy\\bin on Windows", () => {
    const localAppData = makeTempDir("ar-repro-agy-win-");
    const binDir = path.join(localAppData, "agy", "bin");
    const exePath = path.join(binDir, "agy.exe");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(exePath, "binary");

    const res = classifyCliOwnership(CLI_UPDATE_SPECS.antigravity, exePath, {
      platform: "win32",
      home: "C:\\Users\\me",
      env: { LOCALAPPDATA: localAppData },
      realpath: (p) => p,
      isWritable: () => true,
    });

    expect(res.ownership).toBe("user");
    expect(res.method).toBe("self");
  });

  it("keeps provider gate locked during slow update followed by rollback", async () => {
    vi.useFakeTimers();
    const state = {
      status: codexStatus({ version: "0.160.0", loggedIn: true }),
      verifiedAt: Date.now(),
    };
    const registry = new ProviderRegistry([makeAdapter("codex", state)]);
    // Use the default production deadline so a 3.5-minute update followed by a rollback crossing
    // the old 5-minute limit stays locked until rollback finishes.
    const gate = new CliUpdateGate();

    let finishRollback!: () => void;
    let rollbackStarted = false;
    const promise = updateCliProvider(
      {
        registry,
        gate,
        isHostBusy: () => false,
        ownershipOpts: {
          platform: "linux",
          home: "/home/user",
          realpath: (p) => p,
          isWritable: () => true,
        },
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches: () => undefined,
        refreshPath: async () => [],
        execute: async (opts) => {
          if (opts.version === "0.162.0") {
            await new Promise((r) => setTimeout(r, 3.5 * 60_000));
            state.status = codexStatus({ version: "0.162.0", loggedIn: false });
          } else {
            rollbackStarted = true;
            await new Promise<void>((r) => {
              finishRollback = r;
            });
            state.status = codexStatus({ version: "0.160.0", loggedIn: true });
          }
          return {
            ok: true,
            command: `npm install -g @openai/codex@${opts.version}`,
            timedOut: false,
            locked: false,
            error: null,
          };
        },
      },
      { name: "provider.update", providerId: "codex", trigger: "auto", targetVersion: "0.162.0" },
    );

    // Advance past the 3.5-minute update so rollback begins, then past the old 5-minute deadline
    // (5.5 minutes total) while rollback is still executing.
    await vi.advanceTimersByTimeAsync(3.5 * 60_000);
    expect(rollbackStarted).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * 60_000);

    const stillLockedDuringRollback = gate.isUpdating("codex");
    expect(() => gate.assertNotUpdating("codex")).toThrow(/being updated/);
    await expect(gate.track("codex", async () => 1)).rejects.toThrow(/being updated/);

    finishRollback();
    const res = await promise;

    expect(stillLockedDuringRollback).toBe(true);
    expect(res.outcome).toBe("rolled_back");
    expect(gate.isUpdating("codex")).toBe(false);
  });
});
