import type {
  Capability,
  Connection,
  ModelInfo,
  Project,
  ProviderInfo,
  RoleTemplateFile,
  TeamRun,
  TeamSession,
} from "@agent-rishi/contracts";
import type { ModelService } from "../models/model-service";
import type { RouteTarget } from "../models/routing";
import type { SessionPlanningModels } from "./planning-models";

/** Which provider and models stand for a `parallel_validate` step's families. */

/** The models a target's source offers that may do the work of a capability. */
export type OfferedModels = (
  provider: string,
  connectionId: string | null,
  capability: Capability,
) => readonly ModelInfo[];

/**
 * What a sign-in or a connection offers that the model profile allows for a capability. A
 * connection's own list counts, never that of the CLI it runs on.
 */
export function offeredModels(
  runner: { providers: () => readonly Pick<ProviderInfo, "id" | "models">[] },
  connections: { list: () => readonly Pick<Connection, "id" | "models">[] },
  models: Pick<ModelService, "refusal">,
): OfferedModels {
  return (provider, connectionId, capability) => {
    const offered: readonly ModelInfo[] = connectionId
      ? (connections.list().find(({ id }) => id === connectionId)?.models ?? [])
          .filter(({ toolCheck }) => toolCheck?.result !== "failed")
          .map(({ id, name }) => ({ id, label: name ?? id, efforts: [] }))
      : (runner.providers().find(({ id }) => id === provider)?.models ?? []);
    const needed: Capability[] = ["code-agent", capability];
    return offered.filter(({ id: model }) =>
      needed.every((one) => !models.refusal({ provider, model, connectionId }, one)),
    );
  };
}

const FAMILY_MATCHERS: Record<string, (id: string) => boolean> = {
  gpt: (id) =>
    id.includes("gpt") || id.startsWith("o1") || id.startsWith("o3") || id.startsWith("o4"),
  claude: (id) =>
    id.includes("claude") || id.includes("sonnet") || id.includes("opus") || id.includes("haiku"),
  glm: (id) => id.includes("glm") || id.includes("zhipu"),
  gemini: (id) => id.includes("gemini"),
  sarvam: (id) => id.includes("sarvam"),
};

/** Match a runtime model ID to a model family name without hardcoding specific model versions. */
export function modelMatchesFamily(modelId: string, family: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  const fam = family.trim().toLowerCase();
  const matcher = FAMILY_MATCHERS[fam];
  if (matcher) return matcher(normalized);
  return normalized.includes(fam);
}

/**
 * Select one distinct runtime model per requested family from the live catalog.
 * Returns `null` if any requested family has no distinct available model.
 */
export function selectDistinctFamilyModels(
  catalog: readonly ModelInfo[],
  families: readonly string[],
): Map<string, ModelInfo> | null {
  const chosen = new Map<string, ModelInfo>();
  const usedIds = new Set<string>();
  for (const family of families) {
    const match = catalog.find((m) => !usedIds.has(m.id) && modelMatchesFamily(m.id, family));
    if (!match) return null;
    chosen.set(family, match);
    usedIds.add(match.id);
  }
  return chosen;
}

/**
 * The first provider that has a model of every family, with those models. One that lacks a family
 * is passed over: a session must never stand for a family its model isn't of.
 */
export function chooseFamilies(
  deps: {
    models: Pick<SessionPlanningModels, "chooseRole">;
    availableModels?: OfferedModels;
  },
  project: Project,
  role: RoleTemplateFile,
  request: { team: TeamSession; excluded: string[]; families: string[] },
): { target: RouteTarget; models: Map<string, ModelInfo> } | Pick<TeamRun, "status" | "reason"> {
  const { team, excluded, families } = request;
  const lacking: string[] = [];
  for (;;) {
    const selection = deps.models.chooseRole(project, {
      team,
      excluded: [...excluded, ...lacking],
      model: role.model,
    });
    if ("target" in selection) {
      const { target } = selection;
      const offered =
        deps.availableModels?.(target.provider, target.connectionId, role.model.capability) ?? [];
      const models = selectDistinctFamilyModels(offered, families);
      if (models) return { target, models };
      if (!lacking.includes(target.provider)) {
        lacking.push(target.provider);
        continue;
      }
    } else if (!lacking.length || selection.status !== "waiting_model") return selection;
    return {
      status: "waiting_model",
      reason: `missing_distinct_families:${families.join(",")}`,
    };
  }
}
