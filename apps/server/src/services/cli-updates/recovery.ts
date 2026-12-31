import type {
  CliUpdatesStatus,
  ProviderCliUpdateResult,
  ProviderId,
  ProviderStatus,
} from "@agent-rishi/contracts";
import { classifyPostUpdate, cliUpdateSpec } from "@agent-rishi/providers";
import { errorMessage } from "../errors";
import type { RunnerPort } from "../runner-port";
import { addSkippedVersion, type EntryRuntime, persistEntryOutcome } from "./helpers";
import type { CliUpdatePersistedState } from "./store";

export interface RecoveryContext {
  runner: RunnerPort;
  persisted: CliUpdatePersistedState;
  entryRuntime: (id: ProviderId) => EntryRuntime;
  save: () => void;
  emit: () => void;
}

/**
 * Re-detect a CLI whose previous update was interrupted or cut off (crash/stop/restart),
 * clearing the stale `inProgress` marker and reporting what is really installed now.
 */
export async function recoverInterruptedUpdate(
  ctx: RecoveryContext,
  providerId: ProviderId,
): Promise<void> {
  const prev = ctx.persisted.inProgress;
  ctx.persisted.inProgress = null;
  ctx.save();

  const spec = cliUpdateSpec(providerId);
  if (!spec) return;
  const rt = ctx.entryRuntime(providerId);
  if (!ctx.runner.isConnected()) {
    const ok = await ctx.runner.waitForConnection(15_000);
    if (!ok) {
      rt.state = "idle";
      rt.lastResult = `Previous ${spec.displayName} update was interrupted; will check again once connected.`;
      persistEntryOutcome(ctx.persisted, providerId, rt);
      ctx.emit();
      return;
    }
  }
  try {
    const result = await ctx.runner.request(
      { name: "provider.detect", providerId, waitForModels: true },
      60_000,
    );
    const status = result.statuses.find((s) => s.providerId === providerId);
    rt.installed = status?.installed ?? false;
    rt.currentVersion = status?.version ?? null;
    rt.executablePath = status?.executablePath ?? null;
    rt.state = "idle";
    rt.error = null;
    rt.lastResult = status?.installed
      ? `Previous update was interrupted${prev?.targetVersion ? ` (target ${prev.targetVersion})` : ""}; detected ${spec.displayName} ${status.version ?? "(unknown version)"} installed.`
      : `Previous update was interrupted; ${spec.displayName} was not found when re-checked.`;
    persistEntryOutcome(ctx.persisted, providerId, rt);
  } catch (error) {
    rt.state = "idle";
    rt.lastResult = `Previous update was interrupted; could not re-check ${spec.displayName} yet.`;
    rt.error = errorMessage(error);
    persistEntryOutcome(ctx.persisted, providerId, rt);
  }
  ctx.emit();
}

/** Re-verify a CLI whose previous update ended inconclusive (`verificationPending`). */
export async function reverifyPendingCli(
  ctx: RecoveryContext,
  providerId: ProviderId,
): Promise<void> {
  if (!ctx.runner.isConnected()) return;
  const rt = ctx.entryRuntime(providerId);
  const spec = cliUpdateSpec(providerId);
  if (!spec) return;
  try {
    const detect = await ctx.runner.request(
      { name: "provider.detect", providerId, waitForModels: true },
      60_000,
    );
    const status: ProviderStatus | undefined = detect.statuses.find(
      (s) => s.providerId === providerId,
    );
    if (!status) return;
    const checked = classifyPostUpdate({
      displayName: spec.displayName,
      previousStatus: null,
      nextStatus: status,
      modelsOk: true,
    });
    rt.currentVersion = status.version;
    rt.installed = status.installed;
    if (checked.ok) {
      delete ctx.persisted.verificationPending[providerId];
      rt.state = "updated";
      rt.error = null;
      const ver = status.version ? ` ${status.version}` : "";
      rt.lastResult = `Verified ${spec.displayName}${ver}.`;
      persistEntryOutcome(ctx.persisted, providerId, rt);
    } else if (checked.proof === "broken" && status.version) {
      delete ctx.persisted.verificationPending[providerId];
      addSkippedVersion(ctx.persisted, providerId, status.version);
      rt.state = "failed";
      rt.error = checked.message;
      rt.lastResult = checked.message;
      persistEntryOutcome(ctx.persisted, providerId, rt);
    }
  } catch {
    // Still inconclusive; leave verificationPending true to retry later.
  }
}

export type { CliUpdatesStatus, ProviderCliUpdateResult };
