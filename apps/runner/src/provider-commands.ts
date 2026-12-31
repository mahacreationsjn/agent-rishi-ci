import type { ProviderId, RunnerCommand, RunnerCommandResult } from "@agent-rishi/contracts";
import { FORK_POINT_MISSING, OneShotError, refreshProcessPath } from "@agent-rishi/providers";
import { inspectCliProviders, updateCliProvider } from "./cli-update";
import { gateOf } from "./cli-update-gate";
import type { RunnerCore } from "./commands";
import { CommandError } from "./errors";

export type ProviderCommand = Extract<
  RunnerCommand,
  {
    name:
      | "provider.detect"
      | "provider.inspect"
      | "provider.update"
      | "provider.models"
      | "provider.oneShot"
      | "provider.fork";
  }
>;

export async function runProviderCommand(
  core: RunnerCore,
  command: ProviderCommand,
): Promise<RunnerCommandResult<ProviderCommand["name"]>> {
  const { host, registry } = core;
  const cliUpdateGate = gateOf(core);
  switch (command.name) {
    case "provider.detect": {
      const added = await refreshProcessPath();
      if (added.length > 0) core.log?.(`PATH: picked up ${added.join(", ")}`);
      const ids = command.providerId ? [command.providerId] : undefined;
      const statuses = await registry.detect(ids);
      if (command.refreshModels === false) return { statuses };
      if (command.providerId) cliUpdateGate.assertNotUpdating(command.providerId);
      const refreshIds =
        ids ??
        registry
          .list()
          .map((a) => a.id)
          .filter((id) => !cliUpdateGate.isUpdating(id));
      const refreshed = command.providerId
        ? cliUpdateGate.track(command.providerId, () => registry.refreshModels(refreshIds))
        : registry.refreshModels(refreshIds);
      if (!command.waitForModels) return { statuses };
      await refreshed;
      return { statuses: registry.withLevels(statuses), providers: registry.info() };
    }
    case "provider.inspect":
      return { items: await inspectCliProviders({ registry }, command.providerId) };
    case "provider.update":
      return updateCliProvider(
        {
          registry,
          gate: cliUpdateGate,
          isHostBusy: (id) => host.isProviderBusy(id),
          log: core.log,
        },
        command,
      );
    case "provider.models": {
      cliUpdateGate.assertNotUpdating(command.providerId);
      const adapter = registry.get(command.providerId);
      if (!adapter) {
        throw new CommandError("unknown_provider", `No provider "${command.providerId}"`);
      }
      const projectModels = adapter.projectModels?.bind(adapter);
      if (!adapter.capabilities().projectModels || !projectModels) {
        return { models: adapter.models(), warnings: [] };
      }
      return cliUpdateGate.track(command.providerId, () =>
        projectModels(command.projectDir, { refresh: command.refresh ?? false }),
      );
    }
    case "provider.oneShot": {
      const adapter = registry.get(command.providerId);
      const utility = adapter?.utilityModel?.();
      if (!utility) {
        throw new CommandError(
          "unsupported",
          `Provider ${command.providerId} has no utility model`,
        );
      }
      const model = command.model ?? utility.defaultModel;
      try {
        const answer = await cliUpdateGate.track(command.providerId, () =>
          host.utilityJob(command.providerId, command.toolKindsDigest, (signal) =>
            utility.runOneShot({
              prompt: command.prompt,
              system: command.system,
              model,
              timeoutMs: command.timeoutMs,
              signal,
            }),
          ),
        );
        return {
          text: answer.text,
          model: answer.model || model,
          ...(answer.usage ? { usage: answer.usage } : {}),
        };
      } catch (error) {
        if (!(error instanceof OneShotError) || !error.usage) throw error;
        return { text: "", model: error.model || model, usage: error.usage, failed: error.message };
      }
    }
    case "provider.fork": {
      cliUpdateGate.assertNotUpdating(command.providerId);
      const adapter = registry.get(command.providerId);
      const fork = adapter?.forkConversation?.bind(adapter);
      if (!adapter?.capabilities().fork || !fork) {
        throw new CommandError("unsupported", `Provider ${command.providerId} cannot fork`);
      }
      host.assertToolKinds(command.toolKindsDigest);
      host.assertEnforced(command.providerId);
      core.receipts?.recordRunning(command.operationId);
      try {
        const resumeToken = await cliUpdateGate.track(command.providerId, () =>
          fork(command.resumeToken, {
            cwd: command.cwd,
            ...(command.upTo ? { upTo: command.upTo } : {}),
          }),
        );
        core.receipts?.recordSucceeded(command.operationId, resumeToken);
        return { resumeToken };
      } catch (error) {
        const missing = (error as { code?: unknown }).code === FORK_POINT_MISSING;
        const code = missing ? FORK_POINT_MISSING : "fork_failed";
        const message = (error as Error).message;
        core.receipts?.recordFailed(command.operationId, { code, message });
        throw new CommandError(code, message);
      }
    }
  }
}

export function isUpdatingProvider(core: RunnerCore, providerId: ProviderId): boolean {
  return gateOf(core).isUpdating(providerId);
}
