import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CliUpdateMode,
  ProviderCliInspectResult,
  ProviderCliUpdateResult,
  ProviderStatus,
} from "@agent-rishi/contracts";
import { DEFAULT_MAX_CLI_UPDATE_MS } from "@agent-rishi/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CliUpdateService,
  cliUpdatesStateFile,
  loadCliUpdateState,
  saveCliUpdateState,
  UPDATE_REQUEST_TIMEOUT_MS,
} from "../src/services/cli-updates";
import type { RunnerPort, RunnerRouter } from "../src/services/runner-port";

const dirs: string[] = [];
function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "rishi-cli-updates-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStatus(
  providerId: ProviderStatus["providerId"],
  version: string | null,
): ProviderStatus {
  return {
    providerId,
    installed: version !== null,
    version,
    executablePath: version ? `/home/user/.npm-global/bin/${providerId}` : null,
    loggedIn: true,
    authMethod: "chatgpt",
    account: null,
    loginExpiresAt: null,
    supported: true,
    issues: [],
    checkedAt: "2026-12-31T09:00:00.000Z",
  };
}

function makeInspect(overrides: Partial<ProviderCliInspectResult> = {}): ProviderCliInspectResult {
  return {
    providerId: "codex",
    installed: true,
    version: "0.160.0",
    executablePath: "/home/user/.npm-global/lib/node_modules/@openai/codex/bin/codex.js",
    ownership: "user",
    ownershipReason: "Installed via npm (@openai/codex)",
    method: "npm",
    updateCommand: "npm install -g @openai/codex@latest",
    canAutoUpdate: true,
    canRollback: true,
    selfUpdateConfirmed: false,
    ...overrides,
  };
}

function makeRunner(handlers: {
  connected?: boolean;
  inspect?: ProviderCliInspectResult[];
  update?: (cmd: {
    providerId: string;
    trigger: "auto" | "manual";
    targetVersion?: string;
  }) => Promise<ProviderCliUpdateResult>;
  detect?: (providerId?: string) => Promise<ProviderStatus[]>;
  backend?: "wsl" | "ssh";
  runnerId?: string;
  describe?: string;
}): RunnerPort {
  return {
    isConnected: () => handlers.connected ?? true,
    runnerId: () => handlers.runnerId ?? "home",
    providers: () => [],
    mcpProxyUrl: () => null,
    waitForConnection: async () => handlers.connected ?? true,
    ...(handlers.backend ? { remote: () => ({ backend: handlers.backend }) } : {}),
    ...(handlers.describe ? { describe: () => handlers.describe as string } : {}),
    request: async (command) => {
      if (command.name === "provider.inspect") {
        return { items: handlers.inspect ?? [] } as never;
      }
      if (command.name === "provider.update") {
        if (!handlers.update) throw new Error("unexpected update");
        const cmd = command as {
          providerId: string;
          trigger: "auto" | "manual";
          targetVersion?: string;
        };
        return (await handlers.update(cmd)) as never;
      }
      if (command.name === "provider.detect") {
        const cmd = command as { providerId?: string };
        const statuses = handlers.detect ? await handlers.detect(cmd.providerId) : [];
        return { statuses } as never;
      }
      throw new Error(`unexpected command ${command.name}`);
    },
  };
}

function registryFetch(versions: Record<string, string | Error>): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url = decodeURIComponent(String(input));
    for (const [pkg, value] of Object.entries(versions)) {
      if (url.includes(pkg)) {
        if (value instanceof Error) throw value;
        return new Response(JSON.stringify({ latest: value }), { status: 200 });
      }
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("CliUpdateService", () => {
  it("respects off mode for background work while keeping manual Check now and Update now working", async () => {
    const home = makeHome();
    const update = vi.fn<NonNullable<Parameters<typeof makeRunner>[0]["update"]>>(async (cmd) => ({
      providerId: "codex",
      outcome: "updated",
      previousVersion: "0.160.0",
      version: cmd.targetVersion ?? "0.162.0",
      ownership: "user",
      verified: true,
      authOk: true,
      modelsOk: true,
      message: "Updated Codex to 0.162.0 and refreshed models.",
    }));
    const fetchMock = registryFetch({ "@openai/codex": "0.162.0" });
    const service = new CliUpdateService({
      home,
      mode: () => "off",
      runner: makeRunner({ inspect: [makeInspect()], update }),
      registry: "http://127.0.0.1:9999",
      fetch: fetchMock,
    });

    // Background triggers do nothing in off mode.
    await service.runScheduledCycle();
    service.checkOnModelRefresh("codex");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();

    // Explicit Check now and Update now still work.
    const checked = await service.checkNow();
    expect(checked.entries.find((e) => e.providerId === "codex")?.latestVersion).toBe("0.162.0");
    const updated = await service.updateNow("codex");
    expect(updated.outcome).toBe("updated");
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "codex", trigger: "manual" }),
    );
    service.stop();
  });

  it("notify mode checks without auto-updating and stays quiet when offline", async () => {
    const home = makeHome();
    const update = vi.fn();
    const service = new CliUpdateService({
      home,
      mode: () => "notify",
      runner: makeRunner({ inspect: [makeInspect()], update }),
      registry: "http://127.0.0.1:9999",
      fetch: registryFetch({ "@openai/codex": new Error("ECONNREFUSED") }),
    });

    const status = await service.runScheduledCycle();
    const codex = status.entries.find((e) => e.providerId === "codex");
    expect(codex?.currentVersion).toBe("0.160.0");
    expect(codex?.latestVersion).toBeNull();
    expect(codex?.error).toBeNull(); // quiet offline failure
    expect(update).not.toHaveBeenCalled();
    service.stop();
  });

  it("auto mode updates idle user-owned CLIs, skips broken versions, and keeps unverified pending", async () => {
    const home = makeHome();
    let outcome: ProviderCliUpdateResult = {
      providerId: "codex",
      outcome: "rolled_back",
      previousVersion: "0.160.0",
      version: "0.160.0",
      ownership: "user",
      verified: false,
      authOk: true,
      modelsOk: null,
      proof: "broken",
      message: "Rolled back.",
    };
    const update = vi.fn(async () => outcome);
    const mode: CliUpdateMode = "auto";
    const service = new CliUpdateService({
      home,
      mode: () => mode,
      runner: makeRunner({
        inspect: [makeInspect()],
        update,
        detect: async () => [makeStatus("codex", "0.162.0")],
      }),
      registry: "http://127.0.0.1:9999",
      fetch: registryFetch({ "@openai/codex": "0.161.0" }),
    });

    // Broken 0.161.0 -> rolled back and added to skippedVersions.
    await service.runScheduledCycle();
    expect(update).toHaveBeenCalledTimes(1);
    expect(loadCliUpdateState(cliUpdatesStateFile(home)).skippedVersions.codex).toEqual([
      "0.161.0",
    ]);

    // Subsequent cycle skips 0.161.0.
    await service.runScheduledCycle();
    expect(update).toHaveBeenCalledTimes(1);

    // Newer 0.162.0 returning inconclusive -> unverified, NOT skip-listed, pending retry.
    const service2 = new CliUpdateService({
      home,
      mode: () => "auto",
      runner: makeRunner({
        inspect: [makeInspect({ version: "0.160.0" })],
        update,
        detect: async () => [makeStatus("codex", "0.162.0")],
      }),
      registry: "http://127.0.0.1:9999",
      fetch: registryFetch({ "@openai/codex": "0.162.0" }),
    });
    outcome = {
      providerId: "codex",
      outcome: "unverified",
      previousVersion: "0.160.0",
      version: "0.162.0",
      ownership: "user",
      verified: false,
      authOk: null,
      modelsOk: false,
      proof: "inconclusive",
      message: "Couldn't verify yet.",
    };
    await service2.runScheduledCycle();
    const persisted = loadCliUpdateState(cliUpdatesStateFile(home));
    expect(persisted.skippedVersions.codex).toEqual(["0.161.0"]); // 0.162.0 NOT skipped
    expect(persisted.verificationPending.codex).toBe(true);

    // Next cycle re-verifies pending and clears verificationPending once ok.
    await service2.runScheduledCycle();
    const after = loadCliUpdateState(cliUpdatesStateFile(home));
    expect(after.verificationPending.codex).toBeUndefined();
    expect(after.lastOutcome.codex?.state).toBe("updated");
    service.stop();
    service2.stop();
  });

  it("enforces single-CLI mutex so only one CLI updates at a time", async () => {
    const home = makeHome();
    let releaseFirst!: () => void;
    const runner = makeRunner({
      inspect: [makeInspect({ providerId: "claude" }), makeInspect({ providerId: "codex" })],
      update: async (cmd) => {
        if (cmd.providerId === "claude") {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return {
          providerId: cmd.providerId as "claude" | "codex",
          outcome: "updated",
          previousVersion: "1.0.0",
          version: "1.1.0",
          ownership: "user",
          verified: true,
          authOk: true,
          modelsOk: true,
          message: "ok",
        };
      },
    });
    const service = new CliUpdateService({ home, mode: () => "notify", runner });
    const first = service.updateNow("claude");
    const second = await service.updateNow("codex");
    expect(second.outcome).toBe("busy");
    expect(second.message).toContain("one CLI updates at a time");
    releaseFirst();
    expect((await first).outcome).toBe("updated");
    service.stop();
  });

  it("reports WSL and SSH target versions quietly without auto-updating remotes", async () => {
    const home = makeHome();
    const homeRunner = makeRunner({
      inspect: [makeInspect({ providerId: "codex", version: "0.160.0" })],
    });
    const wslRunner = makeRunner({
      backend: "wsl",
      runnerId: "wsl-ubuntu",
      describe: "Ubuntu WSL",
      detect: async () => [makeStatus("codex", "0.158.0")],
    });
    const sshOffline = makeRunner({
      backend: "ssh",
      runnerId: "ssh-dev",
      describe: "Dev Box",
      connected: true,
      detect: async () => {
        throw new Error("unreachable");
      },
    });
    const runners: RunnerRouter = {
      home: () => homeRunner,
      forSession: () => homeRunner,
      forRunnerId: () => homeRunner,
      all: () => [homeRunner, wslRunner, sshOffline],
    };
    const service = new CliUpdateService({
      home,
      mode: () => "notify",
      runner: homeRunner,
      runners,
      registry: "http://127.0.0.1:9999",
      fetch: registryFetch({ "@openai/codex": "0.160.0" }),
    });
    const status = await service.checkNow();
    const codex = status.entries.find((e) => e.providerId === "codex");
    expect(codex?.remoteVersions).toEqual([
      { targetId: "wsl-ubuntu", targetName: "Ubuntu WSL", kind: "wsl", version: "0.158.0" },
    ]);
    service.stop();
  });

  it("recovers interrupted updates on startup by re-detecting the real installed version", async () => {
    const home = makeHome();
    saveCliUpdateState(cliUpdatesStateFile(home), {
      lastCheckedAt: null,
      skippedVersions: {},
      verificationPending: {},
      inProgress: {
        providerId: "codex",
        previousVersion: "0.160.0",
        targetVersion: "0.162.0",
        startedAt: "2026-12-31T08:00:00.000Z",
      },
      lastOutcome: {},
    });
    const service = new CliUpdateService({
      home,
      mode: () => "off",
      runner: makeRunner({
        detect: async () => [makeStatus("codex", "0.161.5")],
      }),
    });
    service.start();
    await vi.waitFor(() => {
      expect(loadCliUpdateState(cliUpdatesStateFile(home)).inProgress).toBeNull();
    });
    await vi.waitFor(() => {
      expect(service.snapshot().entries.find((e) => e.providerId === "codex")?.currentVersion).toBe(
        "0.161.5",
      );
    });
    const codex = service.snapshot().entries.find((e) => e.providerId === "codex");
    expect(codex?.state).toBe("idle");
    expect(codex?.lastResult).toContain("interrupted");
    expect(codex?.lastResult).toContain("0.161.5");
    service.stop();
  });

  it("waits at least as long as the runner's single update + rollback deadline", () => {
    expect(UPDATE_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(DEFAULT_MAX_CLI_UPDATE_MS);
  });

  it("re-detects installed version when provider.update rejects with a timeout", async () => {
    const home = makeHome();
    const requests: Array<{ command: unknown; timeoutMs?: number }> = [];
    const baseRunner = makeRunner({
      inspect: [makeInspect({ version: "0.160.0" })],
      update: async () => {
        throw new Error("runner request timed out");
      },
      detect: async () => [makeStatus("codex", "0.162.0")],
    });
    const runner: RunnerPort = {
      ...baseRunner,
      request: async (command, timeoutMs) => {
        requests.push({ command, timeoutMs });
        return baseRunner.request(command, timeoutMs);
      },
    };
    const service = new CliUpdateService({
      home,
      mode: () => "notify",
      runner,
      registry: "http://127.0.0.1:9999",
      fetch: registryFetch({ "@openai/codex": "0.162.0" }),
    });

    await service.checkNow();
    const result = await service.updateNow("codex");
    const codex = service.snapshot().entries.find((e) => e.providerId === "codex");
    const detectReq = requests.find(
      (r) => (r.command as { name?: string }).name === "provider.detect",
    );

    expect(detectReq?.command).toEqual({
      name: "provider.detect",
      providerId: "codex",
      refreshModels: false,
    });
    expect(detectReq?.timeoutMs).toBeGreaterThan(0);
    expect(detectReq?.timeoutMs).toBeLessThanOrEqual(30_000);
    expect(result.outcome).toBe("failed");
    expect(result.previousVersion).toBe("0.160.0");
    expect(result.version).toBe("0.162.0");
    expect(result.authOk).toBe(true);
    expect(codex?.state).toBe("failed");
    expect(codex?.currentVersion).toBe("0.162.0");
    expect(codex?.lastResult).toContain("0.162.0");
    service.stop();
  });

  it("keeps the previous version when provider.update times out and re-detect also fails", async () => {
    const home = makeHome();
    const service = new CliUpdateService({
      home,
      mode: () => "notify",
      runner: makeRunner({
        inspect: [makeInspect({ version: "0.160.0" })],
        update: async () => {
          throw new Error("runner request timed out");
        },
        detect: async () => {
          throw new Error("runner unreachable");
        },
      }),
      registry: "http://127.0.0.1:9999",
      fetch: registryFetch({ "@openai/codex": "0.162.0" }),
    });

    await service.checkNow();
    const result = await service.updateNow("codex");
    const codex = service.snapshot().entries.find((e) => e.providerId === "codex");

    expect(result.outcome).toBe("failed");
    expect(result.previousVersion).toBe("0.160.0");
    expect(result.version).toBe("0.160.0");
    expect(codex?.state).toBe("failed");
    expect(codex?.currentVersion).toBe("0.160.0");
    service.stop();
  });
});
