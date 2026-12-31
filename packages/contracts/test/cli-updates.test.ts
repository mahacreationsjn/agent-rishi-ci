import { describe, expect, it } from "vitest";
import {
  CliUpdateEntry,
  CliUpdateMode,
  CliUpdatesStatus,
  defaultSettings,
  ProviderCliInspectResult,
  ProviderCliUpdateResult,
  RunnerCommand,
  ServerToClientMessage,
  Settings,
} from "../src";

describe("cli-updates contracts", () => {
  it("defaults settings.providers.cliUpdates to notify and keeps old files compatible", () => {
    expect(defaultSettings().providers.cliUpdates).toBe("notify");
    expect(Settings.parse({}).providers.cliUpdates).toBe("notify");
    expect(Settings.parse({ providers: { autoSwitchOnLimit: false } }).providers.cliUpdates).toBe(
      "notify",
    );
    expect(Settings.parse({ providers: { cliUpdates: "auto" } }).providers.cliUpdates).toBe("auto");
    expect(Settings.parse({ providers: { cliUpdates: "off" } }).providers.cliUpdates).toBe("off");
    expect(() => CliUpdateMode.parse("always")).toThrow();
  });

  it("round-trips CliUpdatesStatus and ws cli_updates messages", () => {
    const entry = CliUpdateEntry.parse({
      providerId: "codex",
      displayName: "Codex",
      installed: true,
      currentVersion: "0.160.0",
      latestVersion: "0.162.0",
      updateAvailable: true,
      executablePath: "/home/user/.local/bin/codex",
      ownership: "user",
      ownershipReason: "Standalone Codex installer",
      updateCommand: "codex update",
      canAutoUpdate: true,
      canCheckLatest: true,
      canRollback: false,
      state: "unverified",
      lastCheckedAt: "2026-12-31T09:00:00.000Z",
      lastUpdatedAt: "2026-12-31T09:05:00.000Z",
      verificationPending: true,
      lastResult: "Updated to 0.162.0; couldn't verify yet due to network error.",
      error: null,
      skippedVersions: ["0.161.0"],
      remoteVersions: [
        { targetId: "wsl-1", targetName: "Ubuntu WSL", kind: "wsl", version: "0.159.0" },
      ],
    });
    const status = CliUpdatesStatus.parse({
      mode: "notify",
      checking: false,
      lastCheckedAt: "2026-12-31T09:00:00.000Z",
      entries: [entry],
    });
    const msg = ServerToClientMessage.parse({ type: "cli_updates", status });
    expect(msg.type).toBe("cli_updates");
    if (msg.type === "cli_updates") {
      expect(msg.status).toEqual(status);
    }
  });

  it("round-trips runner provider.inspect and provider.update commands and results", () => {
    const inspect = RunnerCommand.parse({ name: "provider.inspect", providerId: "claude" });
    expect(inspect.name).toBe("provider.inspect");

    const update = RunnerCommand.parse({
      name: "provider.update",
      providerId: "codex",
      trigger: "auto",
      targetVersion: "0.162.0",
    });
    expect(update.name).toBe("provider.update");

    const inspectResult = ProviderCliInspectResult.parse({
      providerId: "codex",
      installed: true,
      version: "0.160.0",
      executablePath: "/home/user/.codex/packages/standalone/current/bin/codex",
      ownership: "user",
      ownershipReason: "Standalone Codex installer",
      method: "self",
      updateCommand: "codex update",
      canAutoUpdate: true,
      canRollback: false,
      selfUpdateConfirmed: true,
    });
    expect(inspectResult.method).toBe("self");

    const updateResult = ProviderCliUpdateResult.parse({
      providerId: "gemini",
      outcome: "unverified",
      previousVersion: "0.68.0",
      version: "0.69.0",
      ownership: "user",
      verified: false,
      authOk: null,
      modelsOk: false,
      proof: "inconclusive",
      message: "Updated to 0.69.0, but verification timed out; will check again later.",
      error: "timed out",
    });
    expect(updateResult.outcome).toBe("unverified");
    expect(updateResult.proof).toBe("inconclusive");
  });
});
