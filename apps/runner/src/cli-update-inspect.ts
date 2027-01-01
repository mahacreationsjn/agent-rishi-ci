import type {
  ProviderCliInspectResult,
  ProviderCliUpdateResult,
  ProviderId,
  ProviderStatus,
} from "@agent-rishi/contracts";
import {
  type CliOwnershipResult,
  type CliUpdateSpec,
  classifyCliOwnership,
  cliUpdateSpec,
  confirmSelfUpdate,
  findExecutable,
  type OwnershipOptions,
  type ProviderRegistry,
  REAL_CLI_PROVIDER_IDS,
  type ResolvedCommand,
} from "@agent-rishi/providers";

export interface CliInspectDeps {
  registry: ProviderRegistry;
  ownershipOpts?: OwnershipOptions;
  /** Override executable resolution (tests). */
  locate?: (spec: CliUpdateSpec) => Promise<ResolvedCommand | undefined>;
  /** Override self-update `--help` check (tests). */
  confirmHelp?: (exe: ResolvedCommand, subcommand: string) => Promise<boolean>;
}

export async function resolveCliExecutable(
  spec: CliUpdateSpec,
  deps: CliInspectDeps,
): Promise<ResolvedCommand | undefined> {
  if (deps.locate) return deps.locate(spec);
  for (const bin of spec.binaries) {
    const found = await findExecutable(bin);
    if (found.command) return found.command;
  }
  return undefined;
}

export async function inspectOneCli(
  spec: CliUpdateSpec,
  status: ProviderStatus | undefined,
  deps: CliInspectDeps,
): Promise<{
  inspect: ProviderCliInspectResult;
  exe?: ResolvedCommand;
  ownership: CliOwnershipResult;
}> {
  const exe = status?.installed ? await resolveCliExecutable(spec, deps) : undefined;
  const executablePath =
    status?.executablePath ?? (exe ? (exe.kind === "node-script" ? exe.script : exe.path) : null);

  if (!status?.installed || !executablePath) {
    const emptyOwnership: CliOwnershipResult = {
      ownership: "unknown",
      reason: "Not installed",
      method: "none",
      updateCommand: null,
      canRollback: false,
      binaryName: spec.binaries[0] ?? spec.providerId,
    };
    return {
      exe,
      ownership: emptyOwnership,
      inspect: {
        providerId: spec.providerId,
        installed: false,
        version: null,
        executablePath: null,
        ownership: "unknown",
        ownershipReason: "Not installed",
        method: "none",
        updateCommand: null,
        canAutoUpdate: false,
        canRollback: false,
        selfUpdateConfirmed: false,
      },
    };
  }

  let ownership = classifyCliOwnership(spec, executablePath, deps.ownershipOpts);
  let selfUpdateConfirmed = false;
  if (ownership.method === "self" && spec.selfUpdateSubcommand && exe) {
    const confirm = deps.confirmHelp ?? ((cmd, sub) => confirmSelfUpdate(cmd, sub));
    selfUpdateConfirmed = await confirm(exe, spec.selfUpdateSubcommand);
    if (!selfUpdateConfirmed) {
      ownership = {
        ...ownership,
        method: "none",
        reason: `${ownership.reason} (could not confirm \`${ownership.binaryName} ${spec.selfUpdateSubcommand}\` in --help)`,
        updateCommand: null,
        canRollback: false,
      };
    }
  } else if (ownership.method === "self" && !exe) {
    ownership = {
      ...ownership,
      method: "none",
      reason: `${ownership.reason} (executable could not be resolved to check --help)`,
      updateCommand: null,
      canRollback: false,
    };
  }

  const canAutoUpdate = ownership.ownership === "user" && ownership.method !== "none";
  return {
    exe,
    ownership,
    inspect: {
      providerId: spec.providerId,
      installed: true,
      version: status.version,
      executablePath,
      ownership: ownership.ownership,
      ownershipReason: ownership.reason,
      method: ownership.method,
      updateCommand: ownership.updateCommand,
      canAutoUpdate,
      canRollback: ownership.canRollback,
      selfUpdateConfirmed,
    },
  };
}

/** Inspect one or all built-in agent CLIs without refreshing model lists. */
export async function inspectCliProviders(
  deps: CliInspectDeps,
  providerId?: ProviderId,
): Promise<ProviderCliInspectResult[]> {
  const ids = providerId ? [providerId] : [...REAL_CLI_PROVIDER_IDS];
  const statuses = await deps.registry.detect(ids);
  const byId = new Map(statuses.map((s) => [s.providerId, s]));
  const items: ProviderCliInspectResult[] = [];
  for (const id of ids) {
    const spec = cliUpdateSpec(id);
    if (!spec) continue;
    const { inspect } = await inspectOneCli(spec, byId.get(id), deps);
    items.push(inspect);
  }
  return items;
}

/** Run `registry.refreshModels` safely, returning whether it succeeded and any error text. */
export async function refreshModelsSafely(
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

/** Best-effort cache clear, PATH refresh, and re-detect after an expired update/rollback. */
export async function detectAfterExpiry(
  registry: ProviderRegistry,
  providerId: ProviderId,
  clearCaches: () => void,
  refreshPath: () => Promise<unknown>,
  log?: (message: string) => void,
): Promise<ProviderStatus | undefined> {
  clearCaches();
  await refreshPath().catch(() => undefined);
  try {
    const [status] = await registry.detect([providerId]);
    return status;
  } catch (error) {
    log?.(
      `cli-update: post-expiry detect failed for ${providerId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/** Build a failed `provider.update` result factory for when the gate deadline expires. */
export function makeExpiredResult(
  providerId: ProviderId,
  displayName: string,
  previousVersion: string | null,
  ownership: { ownership: ProviderCliUpdateResult["ownership"]; reason?: string | null },
) {
  return (
    updateCommand: string | null,
    detail: string,
    detected?: ProviderStatus,
  ): ProviderCliUpdateResult => ({
    providerId,
    outcome: "failed",
    previousVersion,
    version: detected?.version ?? previousVersion,
    ownership: ownership.ownership,
    ownershipReason: ownership.reason ?? null,
    updateCommand,
    verified: false,
    authOk: detected?.loggedIn ?? null,
    modelsOk: null,
    message: `${displayName} ${detail}.`,
    error: "time limit exceeded",
  });
}
