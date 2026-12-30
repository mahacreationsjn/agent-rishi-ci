import type { Capability, Connection, ModelInfo, ProviderInfo } from "@agent-rishi/contracts";
import type { ModelService } from "../models/model-service";
import type { OfferedModels } from "./parallel-validate";

interface Sources {
  providers: () => readonly Pick<ProviderInfo, "id" | "models">[];
  connections: () => readonly Pick<Connection, "id" | "models">[];
  models: Pick<ModelService, "refusal">;
}

/**
 * What a sign-in or a connection offers that the model profile allows for a capability. A
 * connection's own list counts, never that of the CLI it runs on.
 */
export function offeredModels({ providers, connections, models }: Sources): OfferedModels {
  return (provider, connectionId, capability) => {
    const offered: readonly ModelInfo[] = connectionId
      ? (connections().find(({ id }) => id === connectionId)?.models ?? [])
          .filter(({ toolCheck }) => toolCheck?.result !== "failed")
          .map(({ id, name }) => ({ id, label: name ?? id, efforts: [] }))
      : (providers().find(({ id }) => id === provider)?.models ?? []);
    const needed: Capability[] = ["code-agent", capability];
    return offered.filter(({ id: model }) =>
      needed.every((one) => !models.refusal({ provider, model, connectionId }, one)),
    );
  };
}
