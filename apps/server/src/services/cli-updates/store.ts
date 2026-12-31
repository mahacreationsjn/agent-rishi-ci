import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliUpdateState, ProviderId } from "@agent-rishi/contracts";
import { writeFileDurably } from "@agent-rishi/providers";

export interface CliInProgress {
  providerId: ProviderId;
  previousVersion: string | null;
  targetVersion: string | null;
  startedAt: string;
}

export interface CliPersistedOutcome {
  state: CliUpdateState;
  lastUpdatedAt: string | null;
  lastResult: string | null;
  error: string | null;
}

export interface CliUpdatePersistedState {
  lastCheckedAt: string | null;
  /** Versions proven broken (never inconclusive/timeout/busy). Auto-updates skip them. */
  skippedVersions: Partial<Record<ProviderId, string[]>>;
  /** Providers whose latest update couldn't be verified yet (re-checked on the next cycle). */
  verificationPending: Partial<Record<ProviderId, boolean>>;
  /** Written before dispatching `provider.update` and cleared on completion (crash recovery). */
  inProgress: CliInProgress | null;
  lastOutcome: Partial<Record<ProviderId, CliPersistedOutcome>>;
}

export function emptyCliUpdateState(): CliUpdatePersistedState {
  return {
    lastCheckedAt: null,
    skippedVersions: {},
    verificationPending: {},
    inProgress: null,
    lastOutcome: {},
  };
}

export function cliUpdatesStateFile(home: string): string {
  return join(home, "cli-updates.json");
}

/** Read `<home>/cli-updates.json`; returns empty defaults if missing or unreadable. */
export function loadCliUpdateState(file: string): CliUpdatePersistedState {
  if (!existsSync(file)) return emptyCliUpdateState();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<CliUpdatePersistedState>;
    return {
      lastCheckedAt: typeof raw.lastCheckedAt === "string" ? raw.lastCheckedAt : null,
      skippedVersions:
        raw.skippedVersions && typeof raw.skippedVersions === "object"
          ? { ...raw.skippedVersions }
          : {},
      verificationPending:
        raw.verificationPending && typeof raw.verificationPending === "object"
          ? { ...raw.verificationPending }
          : {},
      inProgress:
        raw.inProgress &&
        typeof raw.inProgress === "object" &&
        typeof raw.inProgress.providerId === "string"
          ? {
              providerId: raw.inProgress.providerId,
              previousVersion:
                typeof raw.inProgress.previousVersion === "string"
                  ? raw.inProgress.previousVersion
                  : null,
              targetVersion:
                typeof raw.inProgress.targetVersion === "string"
                  ? raw.inProgress.targetVersion
                  : null,
              startedAt:
                typeof raw.inProgress.startedAt === "string"
                  ? raw.inProgress.startedAt
                  : new Date().toISOString(),
            }
          : null,
      lastOutcome:
        raw.lastOutcome && typeof raw.lastOutcome === "object" ? { ...raw.lastOutcome } : {},
    };
  } catch {
    return emptyCliUpdateState();
  }
}

/** Atomically persist `<home>/cli-updates.json` (mode 0600, no secrets). */
export function saveCliUpdateState(file: string, state: CliUpdatePersistedState): void {
  writeFileDurably(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}
