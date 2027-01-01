import type {
  CliUpdateEntry,
  CliUpdateState,
  ProviderCliInspectResult,
  ProviderCliUpdateResult,
  ProviderId,
  ProviderStatus,
  RemoteCliVersion,
} from "@agent-rishi/contracts";
import {
  CLI_UPDATE_SPECS,
  isNewerCliVersion,
  type REAL_CLI_PROVIDER_IDS,
} from "@agent-rishi/providers";
import type { RunnerPort, RunnerRouter } from "../runner-port";
import type { CliUpdatePersistedState } from "./store";

const REMOTE_DETECT_TIMEOUT_MS = 20_000;
const INSPECT_TIMEOUT_MS = 30_000;
const ERROR_DETECT_TIMEOUT_MS = 15_000;

export interface EntryRuntime {
  installed: boolean;
  currentVersion: string | null;
  latestVersion: string | null;
  executablePath: string | null;
  ownership: CliUpdateEntry["ownership"];
  ownershipReason: string | null;
  updateCommand: string | null;
  canAutoUpdate: boolean;
  canRollback: boolean;
  state: CliUpdateState;
  lastCheckedAt: string | null;
  lastUpdatedAt: string | null;
  lastResult: string | null;
  error: string | null;
  remoteVersions: RemoteCliVersion[];
}

export function defaultEntryRuntime(
  providerId: ProviderId,
  persisted: CliUpdatePersistedState,
): EntryRuntime {
  const prev = persisted.lastOutcome[providerId];
  return {
    installed: false,
    currentVersion: null,
    latestVersion: null,
    executablePath: null,
    ownership: "unknown",
    ownershipReason: null,
    updateCommand: null,
    canAutoUpdate: false,
    canRollback: false,
    state: prev?.state ?? "idle",
    lastCheckedAt: persisted.lastCheckedAt,
    lastUpdatedAt: prev?.lastUpdatedAt ?? null,
    lastResult: prev?.lastResult ?? null,
    error: prev?.error ?? null,
    remoteVersions: [],
  };
}

export function buildCliUpdateEntry(
  providerId: (typeof REAL_CLI_PROVIDER_IDS)[number],
  rt: EntryRuntime,
  persisted: CliUpdatePersistedState,
): CliUpdateEntry {
  const spec = CLI_UPDATE_SPECS[providerId];
  return {
    providerId,
    displayName: spec.displayName,
    installed: rt.installed,
    currentVersion: rt.currentVersion,
    latestVersion: rt.latestVersion,
    updateAvailable: spec.canCheckLatest && isNewerCliVersion(rt.latestVersion, rt.currentVersion),
    executablePath: rt.executablePath,
    ownership: rt.ownership,
    ownershipReason: rt.ownershipReason,
    updateCommand: rt.updateCommand,
    canAutoUpdate: rt.canAutoUpdate,
    canCheckLatest: spec.canCheckLatest,
    canRollback: rt.canRollback,
    state: rt.state,
    lastCheckedAt: rt.lastCheckedAt,
    lastUpdatedAt: rt.lastUpdatedAt,
    verificationPending: persisted.verificationPending[providerId] === true,
    lastResult: rt.lastResult,
    error: rt.error,
    skippedVersions: [...(persisted.skippedVersions[providerId] ?? [])],
    remoteVersions: [...rt.remoteVersions],
  };
}

export function applyCliUpdateResult(
  providerId: ProviderId,
  targetVersion: string | undefined,
  result: ProviderCliUpdateResult,
  rt: EntryRuntime,
  persisted: CliUpdatePersistedState,
  nowIso: string,
): void {
  rt.ownership = result.ownership;
  if (result.ownershipReason !== undefined) rt.ownershipReason = result.ownershipReason;
  if (result.updateCommand !== undefined) rt.updateCommand = result.updateCommand;
  if (result.version !== null) rt.currentVersion = result.version;
  rt.state = result.outcome;
  rt.lastResult = result.message;
  rt.error = result.error ?? null;

  if (result.outcome === "updated") {
    rt.lastUpdatedAt = nowIso;
    delete persisted.verificationPending[providerId];
  } else if (result.outcome === "unverified") {
    rt.lastUpdatedAt = nowIso;
    persisted.verificationPending[providerId] = true;
  } else if (result.proof === "broken" && targetVersion) {
    addSkippedVersion(persisted, providerId, targetVersion);
    delete persisted.verificationPending[providerId];
  }
  persistEntryOutcome(persisted, providerId, rt);
}

export function addSkippedVersion(
  persisted: CliUpdatePersistedState,
  providerId: ProviderId,
  version: string,
): void {
  const list = persisted.skippedVersions[providerId] ?? [];
  if (!list.includes(version)) {
    persisted.skippedVersions[providerId] = [...list, version];
  }
}

export function persistEntryOutcome(
  persisted: CliUpdatePersistedState,
  providerId: ProviderId,
  rt: EntryRuntime,
): void {
  persisted.lastOutcome[providerId] = {
    state: rt.state,
    lastUpdatedAt: rt.lastUpdatedAt,
    lastResult: rt.lastResult,
    error: rt.error,
  };
}

/** Query the home runner for local CLI version, ownership, and `--help`-confirmed update info. */
export async function inspectLocalClis(
  runner: RunnerPort,
  ids: readonly ProviderId[],
  onError?: (message: string) => void,
): Promise<Map<ProviderId, ProviderCliInspectResult>> {
  const out = new Map<ProviderId, ProviderCliInspectResult>();
  if (!runner.isConnected()) return out;
  try {
    const target = ids.length === 1 ? ids[0] : undefined;
    const result = await runner.request(
      { name: "provider.inspect", ...(target ? { providerId: target } : {}) },
      INSPECT_TIMEOUT_MS,
    );
    for (const item of result.items) out.set(item.providerId, item);
  } catch (error) {
    onError?.(
      `cli-updates: local inspect failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return out;
}

/** Query connected WSL and SSH runners (never auto-updating remotes) for CLI versions. */
export async function collectRemoteCliVersions(
  home: RunnerPort,
  runners: RunnerRouter | undefined,
  ids: readonly ProviderId[],
): Promise<Map<ProviderId, RemoteCliVersion[]>> {
  const out = new Map<ProviderId, RemoteCliVersion[]>();
  const all = runners?.all?.() ?? [];
  const remotes = all.filter((r) => {
    if (r === home || !r.isConnected()) return false;
    const backend = r.remote?.().backend;
    return backend === "wsl" || backend === "ssh";
  });
  await Promise.all(
    remotes.map(async (remote) => {
      const backend = remote.remote?.().backend as "wsl" | "ssh";
      const targetId = remote.runnerId() ?? backend;
      const targetName = remote.describe?.() ?? `${backend.toUpperCase()} runner`;
      try {
        const result = await remote.request(
          { name: "provider.detect", refreshModels: false },
          REMOTE_DETECT_TIMEOUT_MS,
        );
        for (const status of result.statuses) {
          if (!(ids as readonly string[]).includes(status.providerId)) continue;
          if (!status.installed) continue;
          const list = out.get(status.providerId) ?? [];
          list.push({ targetId, targetName, kind: backend, version: status.version });
          out.set(status.providerId, list);
        }
      } catch {
        // Offline or unreachable remote targets stay quiet.
      }
    }),
  );
  return out;
}

/**
 * Best-effort bounded re-detect after `provider.update` rejects (e.g. request timeout),
 * with `refreshModels: false` so it does not refresh model lists or wait on the update gate.
 */
export async function detectCliAfterError(
  runner: RunnerPort,
  providerId: ProviderId,
  onError?: (message: string) => void,
): Promise<ProviderStatus | undefined> {
  if (!runner.isConnected()) return undefined;
  try {
    const result = await runner.request(
      { name: "provider.detect", providerId, refreshModels: false },
      ERROR_DETECT_TIMEOUT_MS,
    );
    return result.statuses.find((s) => s.providerId === providerId);
  } catch (error) {
    onError?.(
      `cli-updates: post-error detect failed for ${providerId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}
