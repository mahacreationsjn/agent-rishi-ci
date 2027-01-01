import type { ProviderCapabilities, ProviderStatus } from "@agent-rishi/contracts";
import { type ProviderAdapter, ProviderRegistry } from "@agent-rishi/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectCliProviders, updateCliProvider } from "../src/cli-update";
import { processMatchesCli } from "../src/cli-update-external";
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
  state: {
    status: ProviderStatus;
    verifiedAt?: number;
    refreshThrows?: Error;
  },
): ProviderAdapter {
  return {
    id,
    displayName: "Codex",
    capabilities: () => CAPS,
    models: () => [],
    detect: async () => state.status,
    refreshModels: async () => {
      if (state.refreshThrows) throw state.refreshThrows;
    },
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

describe("CliUpdateGate", () => {
  afterEach(() => vi.useRealTimers());

  it("blocks update when host or in-flight work is active, and blocks new work while updating", async () => {
    const gate = new CliUpdateGate();
    expect(gate.tryAcquire("codex", () => true)).toBeNull();

    let blocked = false;
    await gate.track("codex", async () => {
      expect(gate.tryAcquire("codex", () => false)).toBeNull();
      blocked = true;
    });
    expect(blocked).toBe(true);

    const lock = gate.tryAcquire("codex", () => false);
    expect(lock).not.toBeNull();
    expect(() => gate.assertNotUpdating("codex")).toThrow(/being updated/);
    await expect(gate.track("codex", async () => 1)).rejects.toThrow(/being updated/);
    lock?.release();
    expect(gate.isUpdating("codex")).toBe(false);
  });

  it("auto-releases after maxUpdateMs and ignores stale generation release", () => {
    vi.useFakeTimers();
    const expired: string[] = [];
    const gate = new CliUpdateGate({
      maxUpdateMs: 1_000,
      onExpire: (id) => expired.push(id),
    });
    const first = gate.tryAcquire("codex", () => false);
    expect(first).not.toBeNull();
    vi.advanceTimersByTime(1_001);
    expect(expired).toEqual(["codex"]);
    expect(first?.isCurrent()).toBe(false);
    expect(gate.isUpdating("codex")).toBe(false);

    // A new lock acquires cleanly and the stale handle cannot release it.
    const second = gate.tryAcquire("codex", () => false);
    expect(second).not.toBeNull();
    first?.release();
    expect(gate.isUpdating("codex")).toBe(true);
    second?.release();
    expect(gate.isUpdating("codex")).toBe(false);
    gate.dispose();
  });
});

describe("external process matching", () => {
  it("matches running external CLI by exe or script commandLine and ignores self pid", () => {
    const opts = { win: false, realpath: (p: string) => p, ignorePids: new Set([100]) };
    expect(
      processMatchesCli(
        {
          pid: 100,
          ppid: 1,
          exe: "/home/user/.local/bin/codex",
          commandLine: "codex",
          cwd: null,
          startedAt: null,
        },
        "/home/user/.local/bin/codex",
        opts,
      ),
    ).toBe(false);
    expect(
      processMatchesCli(
        {
          pid: 200,
          ppid: 1,
          exe: "/home/user/.local/bin/codex",
          commandLine: "codex --secret xyz",
          cwd: null,
          startedAt: null,
        },
        "/home/user/.local/bin/codex",
        opts,
      ),
    ).toBe(true);
    expect(
      processMatchesCli(
        {
          pid: 201,
          ppid: 1,
          exe: "/usr/bin/node",
          commandLine: "node /home/user/.npm-global/lib/node_modules/@openai/codex/bin/codex.js",
          cwd: null,
          startedAt: null,
        },
        "/home/user/.npm-global/lib/node_modules/@openai/codex/bin/codex.js",
        opts,
      ),
    ).toBe(true);
  });
});

describe("updateCliProvider & inspectCliProviders", () => {
  const ownershipOpts = {
    platform: "linux" as const,
    home: "/home/user",
    realpath: (p: string) => p,
    isWritable: () => true,
  };

  it("skips auto update when external process is running", async () => {
    const state = { status: codexStatus(), verifiedAt: Date.now() };
    const registry = new ProviderRegistry([makeAdapter("codex", state)]);
    const execute = vi.fn();
    const res = await updateCliProvider(
      {
        registry,
        gate: new CliUpdateGate(),
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({
          kind: "node-script",
          path: "/usr/bin/node",
          script: state.status.executablePath ?? "",
        }),
        execute,
        readProcessTable: async () => [
          {
            pid: 99999,
            ppid: 1,
            exe: "/usr/bin/node",
            commandLine: `node ${state.status.executablePath}`,
            cwd: null,
            startedAt: null,
          },
        ],
      },
      { name: "provider.update", providerId: "codex", trigger: "auto", targetVersion: "0.162.0" },
    );
    expect(res.outcome).toBe("busy");
    expect(res.message).toContain("outside Agent Rishi");
    expect(execute).not.toHaveBeenCalled();
  });

  it("downgrades self-update when --help does not confirm the subcommand", async () => {
    const status = codexStatus({
      executablePath: "/home/user/.codex/packages/standalone/current/bin/codex",
    });
    const registry = new ProviderRegistry([
      makeAdapter("codex", { status, verifiedAt: Date.now() }),
    ]);
    const items = await inspectCliProviders(
      {
        registry,
        ownershipOpts: { ...ownershipOpts, env: { CODEX_HOME: "/home/user/.codex" } },
        locate: async () => ({
          kind: "native",
          path: "/home/user/.codex/packages/standalone/current/bin/codex",
        }),
        confirmHelp: async () => false,
      },
      "codex",
    );
    expect(items[0]?.canAutoUpdate).toBe(false);
    expect(items[0]?.selfUpdateConfirmed).toBe(false);
    expect(items[0]?.updateCommand).toBeNull();
  });

  it("clears caches, verifies, and refreshes models on successful update", async () => {
    const state = { status: codexStatus({ version: "0.160.0" }), verifiedAt: Date.now() };
    const registry = new ProviderRegistry([makeAdapter("codex", state)]);
    const clearCaches = vi.fn();
    const res = await updateCliProvider(
      {
        registry,
        gate: new CliUpdateGate(),
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches,
        refreshPath: async () => [],
        execute: async () => {
          state.status = codexStatus({ version: "0.162.0" });
          return {
            ok: true,
            command: "npm install -g @openai/codex@0.162.0",
            timedOut: false,
            locked: false,
            error: null,
          };
        },
      },
      { name: "provider.update", providerId: "codex", trigger: "auto", targetVersion: "0.162.0" },
    );
    expect(res.outcome).toBe("updated");
    expect(res.version).toBe("0.162.0");
    expect(res.verified).toBe(true);
    expect(clearCaches).toHaveBeenCalledTimes(1);
  });

  it("keeps new version as unverified on inconclusive check without rolling back", async () => {
    const state: { status: ProviderStatus; verifiedAt?: number; refreshThrows?: Error } = {
      status: codexStatus({ version: "0.160.0", loggedIn: true }),
      verifiedAt: Date.now(),
    };
    const registry = new ProviderRegistry([makeAdapter("codex", state)]);
    const execute = vi.fn(async () => {
      state.status = codexStatus({
        version: "0.162.0",
        loggedIn: null,
        issues: [{ code: "detect_failed", message: "ETIMEDOUT" }],
      });
      return {
        ok: true,
        command: "npm install -g @openai/codex@0.162.0",
        timedOut: false,
        locked: false,
        error: null,
      };
    });
    const res = await updateCliProvider(
      {
        registry,
        gate: new CliUpdateGate(),
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches: () => undefined,
        refreshPath: async () => [],
        execute,
      },
      { name: "provider.update", providerId: "codex", trigger: "auto", targetVersion: "0.162.0" },
    );
    expect(res.outcome).toBe("unverified");
    expect(res.proof).toBe("inconclusive");
    expect(res.version).toBe("0.162.0");
    expect(execute).toHaveBeenCalledTimes(1); // no rollback
  });

  it("rolls back proven-broken npm update to previousVersion", async () => {
    const state = {
      status: codexStatus({ version: "0.160.0", loggedIn: true }),
      verifiedAt: Date.now(),
    };
    const registry = new ProviderRegistry([makeAdapter("codex", state)]);
    const calls: Array<string | undefined> = [];
    const res = await updateCliProvider(
      {
        registry,
        gate: new CliUpdateGate(),
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches: () => undefined,
        refreshPath: async () => [],
        execute: async (opts) => {
          calls.push(opts.version);
          if (opts.version === "0.162.0") {
            state.status = codexStatus({ version: "0.162.0", loggedIn: false });
          } else {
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
    expect(calls).toEqual(["0.162.0", "0.160.0"]);
    expect(res.outcome).toBe("rolled_back");
    expect(res.proof).toBe("broken");
    expect(res.version).toBe("0.160.0");
  });

  it("releases gate when an update hangs past maxUpdateMs and ignores late completion", async () => {
    vi.useFakeTimers();
    const state = { status: codexStatus({ version: "0.160.0" }), verifiedAt: Date.now() };
    const registry = new ProviderRegistry([makeAdapter("codex", state)]);
    const gate = new CliUpdateGate({ maxUpdateMs: 500 });
    let resolveHang!: (v: {
      ok: true;
      command: string;
      timedOut: false;
      locked: false;
      error: null;
    }) => void;
    const promise = updateCliProvider(
      {
        registry,
        gate,
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches: () => undefined,
        refreshPath: async () => [],
        execute: () =>
          new Promise((resolve) => {
            resolveHang = resolve;
          }),
      },
      { name: "provider.update", providerId: "codex", trigger: "manual", targetVersion: "0.162.0" },
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(gate.isUpdating("codex")).toBe(false);
    // Simulate the late update having actually installed 0.162.0 before resolving.
    state.status = codexStatus({ version: "0.162.0", loggedIn: true });
    resolveHang({
      ok: true,
      command: "npm install -g @openai/codex@0.162.0",
      timedOut: false,
      locked: false,
      error: null,
    });
    const res = await promise;
    expect(res.outcome).toBe("failed");
    expect(res.error).toContain("time limit");
    expect(res.previousVersion).toBe("0.160.0");
    expect(res.version).toBe("0.162.0");
    expect(res.authOk).toBe(true);
  });

  it("falls back to previousVersion when post-expiry re-detect fails", async () => {
    vi.useFakeTimers();
    const state = { status: codexStatus({ version: "0.160.0" }), verifiedAt: Date.now() };
    let detectCalls = 0;
    const base = makeAdapter("codex", state);
    const adapter: ProviderAdapter = {
      ...base,
      detect: async () => {
        detectCalls += 1;
        if (detectCalls >= 2) throw new Error("detect exploded");
        return state.status;
      },
    };
    const registry = new ProviderRegistry([adapter]);
    const gate = new CliUpdateGate({ maxUpdateMs: 500 });
    let resolveHang!: (v: {
      ok: true;
      command: string;
      timedOut: false;
      locked: false;
      error: null;
    }) => void;
    const clearCaches = vi.fn();
    const refreshPath = vi.fn(async () => []);
    const promise = updateCliProvider(
      {
        registry,
        gate,
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches,
        refreshPath,
        execute: () =>
          new Promise((resolve) => {
            resolveHang = resolve;
          }),
      },
      { name: "provider.update", providerId: "codex", trigger: "manual", targetVersion: "0.162.0" },
    );
    await vi.advanceTimersByTimeAsync(600);
    resolveHang({
      ok: true,
      command: "npm install -g @openai/codex@0.162.0",
      timedOut: false,
      locked: false,
      error: null,
    });
    const res = await promise;
    expect(clearCaches).toHaveBeenCalledTimes(1);
    expect(refreshPath).toHaveBeenCalledTimes(1);
    expect(res.outcome).toBe("failed");
    expect(res.error).toContain("time limit");
    expect(res.previousVersion).toBe("0.160.0");
    expect(res.version).toBe("0.160.0");
    expect(res.authOk).toBeNull();
  });

  it("keeps previousVersion without re-detecting when deadline expires before starting", async () => {
    const state = { status: codexStatus({ version: "0.160.0" }), verifiedAt: Date.now() };
    const detect = vi.fn(async () => state.status);
    const registry = new ProviderRegistry([{ ...makeAdapter("codex", state), detect }]);
    const gate = new CliUpdateGate({ maxUpdateMs: 500 });
    const origTryAcquire = gate.tryAcquire.bind(gate);
    vi.spyOn(gate, "tryAcquire").mockImplementation((id, isBusy) => {
      const lock = origTryAcquire(id, isBusy);
      if (!lock) return null;
      return { ...lock, isCurrent: () => false, remainingMs: () => 0 };
    });
    const execute = vi.fn();
    const res = await updateCliProvider(
      {
        registry,
        gate,
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches: () => undefined,
        refreshPath: async () => [],
        execute,
      },
      { name: "provider.update", providerId: "codex", trigger: "manual", targetVersion: "0.162.0" },
    );
    expect(execute).not.toHaveBeenCalled();
    expect(detect).toHaveBeenCalledTimes(1);
    expect(res.outcome).toBe("failed");
    expect(res.message).toContain("before starting");
    expect(res.previousVersion).toBe("0.160.0");
    expect(res.version).toBe("0.160.0");
    expect(res.authOk).toBeNull();
  });

  it("does not start rollback after the shared deadline expires during checks", async () => {
    vi.useFakeTimers();
    const state = {
      status: codexStatus({ version: "0.160.0", loggedIn: true }),
      verifiedAt: Date.now(),
    };
    const registry = new ProviderRegistry([makeAdapter("codex", state)]);
    const gate = new CliUpdateGate({ maxUpdateMs: 500 });
    const execute = vi.fn(async (opts: { version?: string; timeoutMs?: number }) => {
      expect(opts.timeoutMs).toBeLessThanOrEqual(500);
      await new Promise((r) => setTimeout(r, 600));
      state.status = codexStatus({ version: "0.162.0", loggedIn: false });
      return {
        ok: true,
        command: `npm install -g @openai/codex@${opts.version}`,
        timedOut: false,
        locked: false,
        error: null,
      };
    });
    const promise = updateCliProvider(
      {
        registry,
        gate,
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches: () => undefined,
        refreshPath: async () => [],
        execute,
      },
      { name: "provider.update", providerId: "codex", trigger: "auto", targetVersion: "0.162.0" },
    );
    await vi.advanceTimersByTimeAsync(700);
    const res = await promise;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(res.outcome).toBe("failed");
    expect(res.error).toContain("time limit");
    expect(res.previousVersion).toBe("0.160.0");
    expect(res.version).toBe("0.162.0");
    expect(res.authOk).toBe(false);
  });

  it("reports already-detected version when lock expires after re-detect", async () => {
    vi.useFakeTimers();
    const state = { status: codexStatus({ version: "0.160.0" }), verifiedAt: Date.now() };
    let detectCalls = 0;
    const base = makeAdapter("codex", state);
    const adapter: ProviderAdapter = {
      ...base,
      detect: async () => {
        detectCalls += 1;
        if (detectCalls === 2) {
          await new Promise((r) => setTimeout(r, 600));
          return state.status;
        }
        return state.status;
      },
    };
    const registry = new ProviderRegistry([adapter]);
    const gate = new CliUpdateGate({ maxUpdateMs: 500 });
    const promise = updateCliProvider(
      {
        registry,
        gate,
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches: () => undefined,
        refreshPath: async () => [],
        execute: async () => {
          state.status = codexStatus({ version: "0.162.0", loggedIn: true });
          return {
            ok: true,
            command: "npm install -g @openai/codex@0.162.0",
            timedOut: false,
            locked: false,
            error: null,
          };
        },
      },
      { name: "provider.update", providerId: "codex", trigger: "manual", targetVersion: "0.162.0" },
    );
    await vi.advanceTimersByTimeAsync(700);
    const res = await promise;
    expect(res.outcome).toBe("failed");
    expect(res.message).toContain("while checking the new version");
    expect(res.previousVersion).toBe("0.160.0");
    expect(res.version).toBe("0.162.0");
    expect(res.authOk).toBe(true);
  });

  it("reports already-detected version when lock expires during model refresh", async () => {
    vi.useFakeTimers();
    const state = { status: codexStatus({ version: "0.160.0" }), verifiedAt: Date.now() };
    const base = makeAdapter("codex", state);
    const adapter: ProviderAdapter = {
      ...base,
      refreshModels: async () => {
        await new Promise((r) => setTimeout(r, 600));
      },
    };
    const registry = new ProviderRegistry([adapter]);
    const gate = new CliUpdateGate({ maxUpdateMs: 500 });
    const promise = updateCliProvider(
      {
        registry,
        gate,
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches: () => undefined,
        refreshPath: async () => [],
        execute: async () => {
          state.status = codexStatus({ version: "0.162.0", loggedIn: true });
          return {
            ok: true,
            command: "npm install -g @openai/codex@0.162.0",
            timedOut: false,
            locked: false,
            error: null,
          };
        },
      },
      { name: "provider.update", providerId: "codex", trigger: "manual", targetVersion: "0.162.0" },
    );
    await vi.advanceTimersByTimeAsync(700);
    const res = await promise;
    expect(res.outcome).toBe("failed");
    expect(res.message).toContain("while refreshing models");
    expect(res.previousVersion).toBe("0.160.0");
    expect(res.version).toBe("0.162.0");
    expect(res.authOk).toBe(true);
  });

  it("reports already-detected broken version when deadline hits before rollback", async () => {
    vi.useFakeTimers();
    const state = {
      status: codexStatus({ version: "0.160.0", loggedIn: true }),
      verifiedAt: Date.now(),
    };
    const base = makeAdapter("codex", state);
    const registry = new ProviderRegistry([base]);
    const gate = new CliUpdateGate({ maxUpdateMs: 500 });
    const execute = vi.fn(async (opts: { version?: string }) => {
      await new Promise((r) => setTimeout(r, 500));
      state.status = codexStatus({ version: "0.162.0", loggedIn: false });
      return {
        ok: true,
        command: `npm install -g @openai/codex@${opts.version}`,
        timedOut: false,
        locked: false,
        error: null,
      };
    });
    const origRemaining = gate.tryAcquire.bind(gate);
    // Simulate lock remaining reaching 0 right after checks finish by advancing clock in remainingMs.
    let checks = 0;
    vi.spyOn(gate, "tryAcquire").mockImplementation((id, isBusy) => {
      const lock = origRemaining(id, isBusy);
      if (!lock) return null;
      return {
        ...lock,
        isCurrent: () => true,
        remainingMs: () => {
          checks += 1;
          // 1st call: before starting; 2nd call: timeoutMs for runUpdate; 3rd call: rollbackTimeoutMs
          return checks >= 3 ? 0 : 500;
        },
      };
    });
    const promise = updateCliProvider(
      {
        registry,
        gate,
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches: () => undefined,
        refreshPath: async () => [],
        execute,
      },
      { name: "provider.update", providerId: "codex", trigger: "auto", targetVersion: "0.162.0" },
    );
    await vi.advanceTimersByTimeAsync(600);
    const res = await promise;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(res.outcome).toBe("failed");
    expect(res.message).toContain("before rolling back");
    expect(res.previousVersion).toBe("0.160.0");
    expect(res.version).toBe("0.162.0");
    expect(res.authOk).toBe(false);
  });

  it("re-detects installed version when rollback finishes late after gate expiry", async () => {
    vi.useFakeTimers();
    const state = {
      status: codexStatus({ version: "0.160.0", loggedIn: true }),
      verifiedAt: Date.now(),
    };
    const registry = new ProviderRegistry([makeAdapter("codex", state)]);
    const gate = new CliUpdateGate({ maxUpdateMs: 500 });
    let resolveRollback!: (v: {
      ok: true;
      command: string;
      timedOut: false;
      locked: false;
      error: null;
    }) => void;
    const execute = vi.fn(async (opts: { version?: string }) => {
      if (opts.version === "0.162.0") {
        state.status = codexStatus({ version: "0.162.0", loggedIn: false });
        return {
          ok: true,
          command: "npm install -g @openai/codex@0.162.0",
          timedOut: false,
          locked: false,
          error: null,
        };
      }
      return new Promise<{
        ok: true;
        command: string;
        timedOut: false;
        locked: false;
        error: null;
      }>((resolve) => {
        resolveRollback = resolve;
      });
    });
    const promise = updateCliProvider(
      {
        registry,
        gate,
        isHostBusy: () => false,
        ownershipOpts,
        locate: async () => ({ kind: "native", path: state.status.executablePath ?? "" }),
        readProcessTable: async () => [],
        clearCaches: () => undefined,
        refreshPath: async () => [],
        execute,
      },
      { name: "provider.update", providerId: "codex", trigger: "auto", targetVersion: "0.162.0" },
    );
    await vi.advanceTimersByTimeAsync(600);
    // Simulate rollback failing to revert: 0.162.0 is still installed when late rollback resolves.
    state.status = codexStatus({ version: "0.162.0", loggedIn: false });
    resolveRollback({
      ok: true,
      command: "npm install -g @openai/codex@0.160.0",
      timedOut: false,
      locked: false,
      error: null,
    });
    const res = await promise;
    expect(res.outcome).toBe("failed");
    expect(res.message).toContain("rollback exceeded its time limit");
    expect(res.previousVersion).toBe("0.160.0");
    expect(res.version).toBe("0.162.0");
    expect(res.authOk).toBe(false);
  });
});
