import type { ProviderCliUpdateResult, ProviderId, RunnerCommandOf } from "@agent-rishi/contracts";
import {
  classifyPostUpdate,
  clearExecutableCache,
  clearSelfUpdateHelpCache,
  cliUpdateSpec,
  DEFAULT_CLI_UPDATE_TIMEOUT_MS,
  type ExecuteCliUpdateOptions,
  type ExecuteCliUpdateResult,
  executeCliUpdate,
  type ProviderRegistry,
  refreshProcessPath,
} from "@agent-rishi/providers";
import { hasExternalCliProcess } from "./cli-update-external";
import type { CliUpdateGate } from "./cli-update-gate";
import { type CliInspectDeps, inspectOneCli } from "./cli-update-inspect";
import type { ProcessRow } from "./process/inside";

export { inspectCliProviders } from "./cli-update-inspect";

export interface CliUpdateDeps extends CliInspectDeps {
  gate: CliUpdateGate;
  isHostBusy: (providerId: string) => boolean;
  log?: (message: string) => void;
  /** Override update execution (tests). */
  execute?: (opts: ExecuteCliUpdateOptions) => Promise<ExecuteCliUpdateResult>;
  /** Override process table reader for external-process detection (tests). */
  readProcessTable?: () => Promise<ProcessRow[]>;
  /** Override cache clearing (tests). */
  clearCaches?: () => void;
  /** Override PATH refresh (tests). */
  refreshPath?: () => Promise<unknown>;
  /** Override command timeout (tests). */
  commandTimeoutMs?: number;
}

/** Run `registry.refreshModels` safely, returning whether it succeeded and any error text. */
async function refreshModelsSafely(
  registry: ProviderRegistry,
  providerId: ProviderId,
): Promise<{ ok: boolean; error: string | null }> {
  const adapter = registry.get(providerId);
  if (!adapter?.refreshModels) return { ok: true, error: null };
  try {
    await adapter.refreshModels();
    const verified = adapter.verifiedAt?.();
    return verified !== undefined
      ? { ok: true, error: null }
      : { ok: false, error: "model list could not be verified" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Safely update (or roll back) one local agent CLI while nothing uses it.
 * Never throws for expected update/verification failures: returns a structured result.
 */
export async function updateCliProvider(
  deps: CliUpdateDeps,
  command: RunnerCommandOf<"provider.update">,
): Promise<ProviderCliUpdateResult> {
  const { providerId, trigger } = command;
  const spec = cliUpdateSpec(providerId);
  if (!spec) {
    return {
      providerId,
      outcome: "external",
      previousVersion: null,
      version: null,
      ownership: "unknown",
      ownershipReason: "This provider has no managed CLI.",
      updateCommand: null,
      verified: false,
      authOk: null,
      modelsOk: null,
      message: `${providerId} has no managed CLI.`,
    };
  }

  const lock = deps.gate.tryAcquire(providerId, deps.isHostBusy);
  if (!lock) {
    return {
      providerId,
      outcome: "busy",
      previousVersion: null,
      version: null,
      ownership: "unknown",
      verified: false,
      authOk: null,
      modelsOk: null,
      message: `${spec.displayName} is busy in Agent Rishi; try again once it is idle.`,
    };
  }

  const clearCaches =
    deps.clearCaches ??
    (() => {
      clearExecutableCache();
      clearSelfUpdateHelpCache();
    });
  const runUpdate = deps.execute ?? executeCliUpdate;
  const maxCommandMs = deps.commandTimeoutMs ?? DEFAULT_CLI_UPDATE_TIMEOUT_MS;
  const remainingTimeoutMs = () => Math.min(maxCommandMs, lock.remainingMs());
  const expiredResult = (
    previousVersion: string | null,
    ownership: { ownership: ProviderCliUpdateResult["ownership"]; reason?: string | null },
    updateCommand: string | null,
    detail: string,
  ): ProviderCliUpdateResult => ({
    providerId,
    outcome: "failed",
    previousVersion,
    version: previousVersion,
    ownership: ownership.ownership,
    ownershipReason: ownership.reason ?? null,
    updateCommand,
    verified: false,
    authOk: null,
    modelsOk: null,
    message: `${spec.displayName} ${detail}.`,
    error: "time limit exceeded",
  });

  try {
    const [previousStatus] = await deps.registry.detect([providerId]);
    const previousVersion = previousStatus?.version ?? null;
    const { inspect, exe, ownership } = await inspectOneCli(spec, previousStatus, deps);

    if (!inspect.installed || !exe) {
      return {
        providerId,
        outcome: "external",
        previousVersion,
        version: previousVersion,
        ownership: ownership.ownership,
        ownershipReason: ownership.reason,
        updateCommand: ownership.updateCommand,
        verified: false,
        authOk: previousStatus?.loggedIn ?? null,
        modelsOk: null,
        message: `${spec.displayName} is not installed.`,
      };
    }

    if (ownership.ownership !== "user" || ownership.method === "none") {
      return {
        providerId,
        outcome: "external",
        previousVersion,
        version: previousVersion,
        ownership: ownership.ownership,
        ownershipReason: ownership.reason,
        updateCommand: ownership.updateCommand,
        verified: false,
        authOk: previousStatus?.loggedIn ?? null,
        modelsOk: null,
        message: ownership.updateCommand
          ? `${ownership.reason} (${inspect.executablePath}). Run \`${ownership.updateCommand}\` to update ${spec.displayName}.`
          : `${ownership.reason} (${inspect.executablePath}). ${spec.displayName} is reported only and not updated automatically.`,
      };
    }

    // In auto mode, leave the CLI alone if it is running outside Agent Rishi.
    if (trigger === "auto") {
      const runningExternally = await hasExternalCliProcess(spec, inspect.executablePath, {
        readTable: deps.readProcessTable,
      });
      if (runningExternally) {
        return {
          providerId,
          outcome: "busy",
          previousVersion,
          version: previousVersion,
          ownership: ownership.ownership,
          ownershipReason: ownership.reason,
          updateCommand: ownership.updateCommand,
          verified: false,
          authOk: previousStatus?.loggedIn ?? null,
          modelsOk: null,
          message: `Skipped automatic update: ${spec.displayName} appears to be running outside Agent Rishi.`,
        };
      }
    }

    if (!lock.isCurrent() || remainingTimeoutMs() <= 0) {
      return expiredResult(
        previousVersion,
        ownership,
        ownership.updateCommand,
        "update exceeded its time limit before starting",
      );
    }

    const version = command.rollbackTo ?? command.targetVersion;
    const execResult = await runUpdate({
      spec,
      method: ownership.method,
      exe,
      version: ownership.method === "npm" ? version : undefined,
      timeoutMs: remainingTimeoutMs(),
    });

    if (!lock.isCurrent()) {
      deps.log?.(`cli-update: ignoring late completion for ${providerId} (lock expired)`);
      return expiredResult(
        previousVersion,
        ownership,
        ownership.updateCommand,
        "update exceeded its time limit",
      );
    }

    clearCaches();
    await (deps.refreshPath ?? refreshProcessPath)().catch(() => undefined);

    if (!execResult.ok) {
      const [afterFail] = await deps.registry.detect([providerId]);
      const why = execResult.locked
        ? `The file appears to be locked by another running ${spec.displayName} process. Close it and try again.`
        : (execResult.error ?? "update command failed");
      return {
        providerId,
        outcome: "failed",
        previousVersion,
        version: afterFail?.version ?? previousVersion,
        ownership: ownership.ownership,
        ownershipReason: ownership.reason,
        updateCommand: execResult.command || ownership.updateCommand,
        verified: false,
        authOk: afterFail?.loggedIn ?? null,
        modelsOk: null,
        message: `Could not update ${spec.displayName}: ${why}`,
        error: execResult.error,
      };
    }

    // Re-detect (version, login) and refresh model list so new models appear immediately.
    const [nextStatus] = await deps.registry.detect([providerId]);
    if (!lock.isCurrent()) {
      deps.log?.(`cli-update: lock expired after re-detect for ${providerId}`);
      return expiredResult(
        previousVersion,
        ownership,
        execResult.command || ownership.updateCommand,
        "update exceeded its time limit while checking the new version",
      );
    }
    const models = await refreshModelsSafely(deps.registry, providerId);
    if (!lock.isCurrent()) {
      deps.log?.(`cli-update: lock expired after model refresh for ${providerId}`);
      return expiredResult(
        previousVersion,
        ownership,
        execResult.command || ownership.updateCommand,
        "update exceeded its time limit while refreshing models",
      );
    }
    const verified = classifyPostUpdate({
      displayName: spec.displayName,
      previousStatus: previousStatus ?? null,
      nextStatus: nextStatus ?? {
        providerId,
        installed: false,
        version: null,
        executablePath: null,
        loggedIn: null,
        authMethod: null,
        account: null,
        loginExpiresAt: null,
        supported: false,
        issues: [],
        checkedAt: new Date().toISOString(),
      },
      modelsOk: models.ok,
      modelsError: models.error,
    });

    if (verified.ok) {
      return {
        providerId,
        outcome: "updated",
        previousVersion,
        version: nextStatus?.version ?? null,
        ownership: ownership.ownership,
        ownershipReason: ownership.reason,
        updateCommand: execResult.command,
        verified: true,
        authOk: verified.authOk,
        modelsOk: verified.modelsOk,
        message: verified.message,
      };
    }

    // Inconclusive checks never roll back and never skip-list the version.
    if (verified.proof === "inconclusive") {
      return {
        providerId,
        outcome: "unverified",
        previousVersion,
        version: nextStatus?.version ?? null,
        ownership: ownership.ownership,
        ownershipReason: ownership.reason,
        updateCommand: execResult.command,
        verified: false,
        authOk: verified.authOk,
        modelsOk: verified.modelsOk,
        proof: "inconclusive",
        message: verified.message,
        error: models.error,
      };
    }

    // Proven broken: roll back only when the installer can pin the previous version.
    if (ownership.canRollback && previousVersion && !command.rollbackTo) {
      const rollbackTimeoutMs = remainingTimeoutMs();
      if (!lock.isCurrent() || rollbackTimeoutMs <= 0) {
        return expiredResult(
          previousVersion,
          ownership,
          execResult.command || ownership.updateCommand,
          "update exceeded its time limit before rolling back",
        );
      }
      const rollback = await runUpdate({
        spec,
        method: "npm",
        exe,
        version: previousVersion,
        timeoutMs: rollbackTimeoutMs,
      });
      if (!lock.isCurrent()) {
        deps.log?.(
          `cli-update: ignoring late rollback completion for ${providerId} (lock expired)`,
        );
        return expiredResult(
          previousVersion,
          ownership,
          rollback.command || ownership.updateCommand,
          "rollback exceeded its time limit",
        );
      }
      clearCaches();
      const [restored] = await deps.registry.detect([providerId]);
      if (lock.isCurrent()) await refreshModelsSafely(deps.registry, providerId);
      if (rollback.ok) {
        return {
          providerId,
          outcome: "rolled_back",
          previousVersion,
          version: restored?.version ?? previousVersion,
          ownership: ownership.ownership,
          ownershipReason: ownership.reason,
          updateCommand: rollback.command,
          verified: false,
          authOk: restored?.loggedIn ?? null,
          modelsOk: null,
          proof: "broken",
          message: `${verified.message} Rolled back to ${restored?.version ?? previousVersion}.`,
          error: verified.message,
        };
      }
      return {
        providerId,
        outcome: "failed",
        previousVersion,
        version: restored?.version ?? nextStatus?.version ?? null,
        ownership: ownership.ownership,
        ownershipReason: ownership.reason,
        updateCommand: rollback.command,
        verified: false,
        authOk: restored?.loggedIn ?? null,
        modelsOk: null,
        proof: "broken",
        message: `${verified.message} Rollback to ${previousVersion} also failed: ${rollback.error ?? "unknown error"}`,
        error: rollback.error ?? verified.message,
      };
    }

    return {
      providerId,
      outcome: "failed",
      previousVersion,
      version: nextStatus?.version ?? null,
      ownership: ownership.ownership,
      ownershipReason: ownership.reason,
      updateCommand: execResult.command,
      verified: false,
      authOk: verified.authOk,
      modelsOk: verified.modelsOk,
      proof: "broken",
      message: `${verified.message} This installer cannot roll back to ${previousVersion ?? "the previous version"} automatically.`,
      error: verified.message,
    };
  } finally {
    lock.release();
  }
}
