import { type ManagedModelProfile, signInSource } from "@agent-rishi/contracts";
import type { MediaEngineDescriptor } from "@agent-rishi/providers";
import type { Db } from "../../db/client";
import type { EventStore } from "../../events/store";
import type { SettingsStore } from "../../settings-store";
import type { ConnectionService } from "../connections/connection-service";
import type { InboxService } from "../inbox-service";
import type { RunnerPort, RunnerRouter } from "../runner-port";
import type { SetupService } from "../setup/setup-service";
import type { UsageService } from "../usage/usage-service";
import { ModelService } from "./model-service";
import { NewestModelService } from "./newest-model";

export type { NewestModelService };

/** Construct `ModelService` and `NewestModelService` together (keeps `container.ts` short). */
export function createModelServices(deps: {
  paths: { profiles: string };
  managedModelProfile?: ManagedModelProfile;
  db: Db;
  store: EventStore;
  inbox: InboxService;
  settings: SettingsStore;
  runner: RunnerPort;
  runners: RunnerRouter;
  connections: ConnectionService;
  mediaEngines: readonly MediaEngineDescriptor[];
  setup: () => SetupService | undefined;
  usage: () => UsageService | undefined;
  log?: (message: string) => void;
}): { models: ModelService; newestModel: NewestModelService } {
  const onSettingsChanged = (settings: ReturnType<SettingsStore["get"]>) =>
    deps.store.append([{ type: "settings.updated", sessionId: null, payload: { settings } }]);
  const models = new ModelService({
    profilesDir: deps.paths.profiles,
    managedProfile: deps.managedModelProfile,
    settings: deps.settings,
    providers: () => deps.runner.providers(),
    connections: () => deps.connections.list(),
    mediaEngines: deps.mediaEngines,
    onSettingsChanged,
  });
  const newestModel = new NewestModelService({
    db: deps.db,
    inbox: deps.inbox,
    settings: deps.settings,
    runner: deps.runner,
    runnerForTarget: (targetKey) => {
      if (targetKey === "local") return deps.runner;
      const port = deps.runners.forRunnerId(targetKey);
      return port.remote && port.runnerId() === targetKey ? port : undefined;
    },
    authMethod: (provider) => {
      const status = deps.setup()?.lastStatus;
      if (!status) return undefined;
      const check = status.checks.find((c) => c.id === provider);
      return check && "authMethod" in check ? (check.authMethod ?? null) : null;
    },
    requestBillingCheck: () => {
      const setup = deps.setup();
      if (!setup || setup.lastStatus) return;
      void setup.status().catch((err) => {
        deps.log?.(`billing check failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    },
    refusal: (provider, model) => models.refusal({ provider, model }, "code-agent"),
    budgetHolds: ({ role, provider, model, projectId }) =>
      deps.usage()?.budgetGate({
        projectId,
        role,
        connection: signInSource(provider),
        provider,
        model,
        sessionId: null,
      }) ?? [],
    onSettingsChanged,
    log: deps.log,
  });
  return { models, newestModel };
}
