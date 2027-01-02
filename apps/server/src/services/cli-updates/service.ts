import {
  type CliUpdateMode,
  type CliUpdatesStatus,
  type ProviderCliUpdateResult,
  ProviderId,
} from "@agent-rishi/contracts";
import {
  checkCliLatestVersion,
  cliUpdateSpec,
  DEFAULT_MAX_CLI_UPDATE_MS,
  isNewerCliVersion,
  REAL_CLI_PROVIDER_IDS,
} from "@agent-rishi/providers";
import { errorMessage, ServiceError } from "../errors";
import type { RunnerPort, RunnerRouter } from "../runner-port";
import {
  applyCliUpdateResult,
  buildCliUpdateEntry,
  collectRemoteCliVersions,
  defaultEntryRuntime,
  detectCliAfterError,
  type EntryRuntime,
  inspectLocalClis,
  persistEntryOutcome,
} from "./helpers";
import { recoverInterruptedUpdate, reverifyPendingCli } from "./recovery";
import {
  type CliUpdatePersistedState,
  cliUpdatesStateFile,
  loadCliUpdateState,
  saveCliUpdateState,
} from "./store";

const ONE_DAY_MS = 24 * 60 * 60_000;
/** Wait longer than the runner's single deadline so the server never clears `inProgress` early. */
export const UPDATE_REQUEST_TIMEOUT_MS = DEFAULT_MAX_CLI_UPDATE_MS + 30_000;

export interface CliUpdateServiceDeps {
  home: string;
  mode: () => CliUpdateMode;
  runner: RunnerPort;
  runners?: RunnerRouter;
  registry?: string;
  fetch?: typeof fetch;
  now?: () => number;
  intervalMs?: number;
  log?: (message: string) => void;
}

/**
 * Checks for newer agent CLI versions daily (and non-blockingly on Refresh models), persists
 * state in `<home>/cli-updates.json`, recovers interrupted updates on startup, reports WSL/SSH
 * target versions, and dispatches single-CLI-at-a-time updates to the home runner.
 */
export class CliUpdateService {
  private readonly file: string;
  private readonly persisted: CliUpdatePersistedState;
  private readonly runtime = new Map<ProviderId, EntryRuntime>();
  private readonly listeners = new Set<(status: CliUpdatesStatus) => void>();
  private timer: NodeJS.Timeout | undefined;
  private checking = false;
  private updatingProvider: ProviderId | null = null;
  private activeCheck: Promise<CliUpdatesStatus> | null = null;
  private started = false;
  private stopped = false;

  constructor(private readonly deps: CliUpdateServiceDeps) {
    this.file = cliUpdatesStateFile(deps.home);
    this.persisted = loadCliUpdateState(this.file);
    for (const id of REAL_CLI_PROVIDER_IDS) {
      this.runtime.set(id, defaultEntryRuntime(id, this.persisted));
    }
  }

  /** Start interrupted-update recovery and (unless mode is `off`) the daily background check. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    void this.recoverInterruptedAndStart();
    this.timer = setInterval(() => {
      if (this.deps.mode() === "off") return;
      void this.runScheduledCycle();
    }, this.deps.intervalMs ?? ONE_DAY_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  onChange(listener: (status: CliUpdatesStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Current snapshot without contacting the registry or runner. */
  snapshot(): CliUpdatesStatus {
    return {
      mode: this.deps.mode(),
      checking: this.checking,
      lastCheckedAt: this.persisted.lastCheckedAt,
      entries: REAL_CLI_PROVIDER_IDS.map((id) =>
        buildCliUpdateEntry(id, this.entryRuntime(id), this.persisted),
      ),
    };
  }

  /** Explicit user "Check now" — works even when mode is `off`. Never auto-updates. */
  async checkNow(opts: { providerId?: ProviderId } = {}): Promise<CliUpdatesStatus> {
    if (this.activeCheck) return this.activeCheck;
    const run = this.performCheck(
      opts.providerId ? [opts.providerId] : [...REAL_CLI_PROVIDER_IDS],
    ).finally(() => {
      this.activeCheck = null;
      this.checking = false;
      this.emit();
    });
    this.activeCheck = run;
    return run;
  }

  /** Non-blocking check triggered by Refresh models. Skipped entirely when mode is `off`. */
  checkOnModelRefresh(providerId: string): void {
    if (this.deps.mode() === "off") return;
    const parsed = ProviderId.safeParse(providerId);
    if (!parsed.success || !(REAL_CLI_PROVIDER_IDS as readonly string[]).includes(parsed.data)) {
      return;
    }
    void this.checkNow({ providerId: parsed.data }).catch((error) => {
      this.deps.log?.(`cli-updates: background check failed: ${errorMessage(error)}`);
    });
  }

  /** Daily scheduled check; in `auto` mode updates eligible idle user-owned CLIs one at a time. */
  async runScheduledCycle(): Promise<CliUpdatesStatus> {
    const mode = this.deps.mode();
    if (mode === "off") return this.snapshot();
    const status = await this.checkNow();
    if (mode !== "auto" || this.stopped) return status;

    for (const entry of status.entries) {
      if (this.stopped || this.deps.mode() !== "auto") break;
      if (!entry.installed || !entry.canAutoUpdate) continue;
      if (entry.verificationPending) {
        await this.reverifyPending(entry.providerId);
        continue;
      }
      if (!entry.updateAvailable || !entry.latestVersion) continue;
      if (entry.skippedVersions.includes(entry.latestVersion)) continue;
      await this.runUpdate(entry.providerId, "auto", entry.latestVersion);
    }
    return this.snapshot();
  }

  /** Explicit user "Update now" — works even when mode is `off`. */
  async updateNow(providerIdRaw: string): Promise<ProviderCliUpdateResult> {
    const parsed = ProviderId.safeParse(providerIdRaw);
    if (!parsed.success || !(REAL_CLI_PROVIDER_IDS as readonly string[]).includes(parsed.data)) {
      throw new ServiceError(404, "unknown_provider", `No CLI provider "${providerIdRaw}"`);
    }
    const providerId = parsed.data;
    if (!this.deps.runner.isConnected()) {
      throw new ServiceError(503, "runner_unavailable", "The runner is not connected");
    }
    const rt = this.entryRuntime(providerId);
    const targetVersion =
      rt.latestVersion && isNewerCliVersion(rt.latestVersion, rt.currentVersion)
        ? rt.latestVersion
        : undefined;
    return this.runUpdate(providerId, "manual", targetVersion);
  }

  /**
   * Re-detect a CLI whose previous update was interrupted or cut off (crash/stop/restart),
   * clearing the stale `inProgress` marker and reporting what is really installed now.
   */
  async recoverInterrupted(providerId: ProviderId): Promise<void> {
    await recoverInterruptedUpdate(this.recoveryCtx(), providerId);
  }

  private recoveryCtx() {
    return {
      runner: this.deps.runner,
      persisted: this.persisted,
      entryRuntime: (id: ProviderId) => this.entryRuntime(id),
      save: () => this.save(),
      emit: () => this.emit(),
    };
  }

  private async recoverInterruptedAndStart(): Promise<void> {
    if (this.persisted.inProgress) {
      await this.recoverInterrupted(this.persisted.inProgress.providerId);
    }
    if (!this.stopped && this.deps.mode() !== "off") {
      await this.runScheduledCycle().catch((error) => {
        this.deps.log?.(`cli-updates: initial check failed: ${errorMessage(error)}`);
      });
    }
  }

  private async performCheck(ids: readonly ProviderId[]): Promise<CliUpdatesStatus> {
    this.checking = true;
    const nowIso = new Date(this.now()).toISOString();
    this.emit();

    const inspected = await inspectLocalClis(this.deps.runner, ids, this.deps.log);
    await Promise.all(
      ids.map(async (id) => {
        const spec = cliUpdateSpec(id);
        if (!spec) return;
        const rt = this.entryRuntime(id);
        const info = inspected.get(id);
        if (info) {
          rt.installed = info.installed;
          rt.currentVersion = info.version;
          rt.executablePath = info.executablePath;
          rt.ownership = info.ownership;
          rt.ownershipReason = info.ownershipReason;
          rt.updateCommand = info.updateCommand;
          rt.canAutoUpdate = info.canAutoUpdate;
          rt.canRollback = info.canRollback;
        }
        rt.lastCheckedAt = nowIso;
        if (spec.canCheckLatest && spec.npmPackage && rt.installed) {
          const { latest } = await checkCliLatestVersion(spec.npmPackage, {
            registry: this.deps.registry,
            fetch: this.deps.fetch,
          });
          if (latest) rt.latestVersion = latest;
        }
      }),
    );

    for (const id of ids) {
      if (this.persisted.verificationPending[id]) await this.reverifyPending(id);
    }
    const remoteMap = await collectRemoteCliVersions(this.deps.runner, this.deps.runners, ids);
    for (const id of ids) this.entryRuntime(id).remoteVersions = remoteMap.get(id) ?? [];

    this.persisted.lastCheckedAt = nowIso;
    this.save();
    return this.snapshot();
  }

  private async reverifyPending(providerId: ProviderId): Promise<void> {
    await reverifyPendingCli(this.recoveryCtx(), providerId);
  }

  private async runUpdate(
    providerId: ProviderId,
    trigger: "auto" | "manual",
    targetVersion?: string,
  ): Promise<ProviderCliUpdateResult> {
    if (this.updatingProvider) {
      const busyName = cliUpdateSpec(this.updatingProvider)?.displayName ?? this.updatingProvider;
      return {
        providerId,
        outcome: "busy",
        previousVersion: this.entryRuntime(providerId).currentVersion,
        version: this.entryRuntime(providerId).currentVersion,
        ownership: this.entryRuntime(providerId).ownership,
        verified: false,
        authOk: null,
        modelsOk: null,
        message: `Waiting for ${busyName} update to finish (one CLI updates at a time).`,
      };
    }

    const rt = this.entryRuntime(providerId);
    this.updatingProvider = providerId;
    rt.state = "updating";
    rt.error = null;
    this.persisted.inProgress = {
      providerId,
      previousVersion: rt.currentVersion,
      targetVersion: targetVersion ?? null,
      startedAt: new Date(this.now()).toISOString(),
    };
    this.save();
    this.emit();

    try {
      const result = await this.deps.runner.request(
        {
          name: "provider.update",
          providerId,
          trigger,
          ...(targetVersion ? { targetVersion } : {}),
        },
        UPDATE_REQUEST_TIMEOUT_MS,
      );
      applyCliUpdateResult(
        providerId,
        targetVersion,
        result,
        rt,
        this.persisted,
        new Date(this.now()).toISOString(),
      );
      return result;
    } catch (error) {
      const msg = errorMessage(error);
      const displayName = cliUpdateSpec(providerId)?.displayName ?? providerId;
      const previousVersion = rt.currentVersion;
      const detected = await detectCliAfterError(this.deps.runner, providerId, this.deps.log);
      if (detected) {
        rt.installed = detected.installed;
        if (detected.version !== null || !detected.installed) {
          rt.currentVersion = detected.version;
        }
        rt.executablePath = detected.executablePath;
      }
      const version = detected
        ? detected.version !== null || !detected.installed
          ? detected.version
          : previousVersion
        : previousVersion;
      const versionNote =
        detected?.installed && detected.version && detected.version !== previousVersion
          ? ` (detected ${displayName} ${detected.version} installed)`
          : detected && !detected.installed
            ? ` (${displayName} was not found when re-checked)`
            : "";
      rt.state = "failed";
      rt.error = msg;
      rt.lastResult = `Could not update ${displayName}: ${msg}${versionNote}`;
      persistEntryOutcome(this.persisted, providerId, rt);
      return {
        providerId,
        outcome: "failed",
        previousVersion,
        version,
        ownership: rt.ownership,
        verified: false,
        authOk: detected?.loggedIn ?? null,
        modelsOk: null,
        message: rt.lastResult,
        error: msg,
      };
    } finally {
      this.persisted.inProgress = null;
      this.updatingProvider = null;
      this.save();
      this.emit();
    }
  }

  private entryRuntime(providerId: ProviderId): EntryRuntime {
    let rt = this.runtime.get(providerId);
    if (!rt) {
      rt = defaultEntryRuntime(providerId, this.persisted);
      this.runtime.set(providerId, rt);
    }
    return rt;
  }

  private save(): void {
    try {
      saveCliUpdateState(this.file, this.persisted);
    } catch (error) {
      this.deps.log?.(`cli-updates: failed to save state: ${errorMessage(error)}`);
    }
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const status = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch {
        // Keep notifying other listeners.
      }
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
