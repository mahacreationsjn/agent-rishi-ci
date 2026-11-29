import {
  BUILT_IN_PROFILE,
  CAPABILITIES,
  type Capability,
  type CapabilityOrigin,
  type CatalogModel,
  type ModelCapabilityChange,
  type ModelCatalog,
  type ProfileInfo,
} from "@agent-rishi/contracts";
import type { ModelsApi } from "../feature-apis";

const delay = <T>(value: T, ms = 60): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(structuredClone(value)), ms));

const BUILT_IN: ProfileInfo = {
  name: null,
  label: "Built-in: everything",
  description: "Allows every model of every CLI sign-in and connection, for every capability.",
  error: null,
};

/** The mock's models: what probing and the built-in profile give them. */
const BASE: Array<{
  source: CatalogModel["source"];
  sourceLabel: string;
  model: string;
  name: string | null;
  probed: Capability[];
}> = [
  {
    source: "sign-in:claude",
    sourceLabel: "Claude Code sign-in",
    model: "demo-opus",
    name: "Demo Opus",
    probed: ["code-agent"],
  },
  {
    source: "sign-in:claude",
    sourceLabel: "Claude Code sign-in",
    model: "demo-haiku",
    name: "Demo Haiku",
    probed: ["code-agent"],
  },
  {
    source: "sign-in:codex",
    sourceLabel: "Codex sign-in",
    model: "demo-codex",
    name: null,
    probed: ["code-agent"],
  },
];

/**
 * The mock server's model profiles: the built-in one, a valid `team` file and a `broken` one,
 * and owner's capability changes kept in memory.
 */
export function mockModels(): ModelsApi {
  const changes = new Map<string, ModelCapabilityChange>();
  const catalog = (): ModelCatalog => ({
    profile: BUILT_IN,
    warnings: [],
    models: BASE.map((m) => {
      const change = changes.get(`${m.source}\n${m.model}`);
      const origins: Partial<Record<Capability, CapabilityOrigin[]>> = {};
      for (const c of m.probed) origins[c] = ["probe"];
      for (const c of change?.add ?? []) origins[c] = [...(origins[c] ?? []), "owner"];
      for (const c of change?.remove ?? []) delete origins[c];
      return {
        source: m.source,
        sourceLabel: m.sourceLabel,
        model: m.model,
        name: m.name,
        capabilities: CAPABILITIES.filter((c) => origins[c]),
        origins,
        removed: change?.remove ?? [],
        allowed: [...CAPABILITIES],
      };
    }),
  });
  return {
    catalog: () => delay(catalog()),
    policy: () => delay({ profile: BUILT_IN_PROFILE, info: BUILT_IN, connections: [] }),
    profiles: () =>
      delay({
        active: null,
        activeProfile: BUILT_IN,
        builtIn: BUILT_IN,
        dir: "~/.agent-rishi/profiles",
        profiles: [
          {
            name: "team",
            label: "Team",
            description: "Only what the team agreed on.",
            error: null,
          },
          {
            name: "broken",
            label: "broken",
            description: null,
            error: "broken.yaml isn't a valid profile at allow: Invalid input",
          },
        ],
      }),
    /** As the server does it: from what probing gives the model now. */
    async setCapability(req) {
      const key = `${req.source}\n${req.model}`;
      const given =
        BASE.find((m) => m.source === req.source && m.model === req.model)?.probed ?? [];
      const now = changes.get(key);
      let add = (now?.add ?? []).filter((c) => c !== req.capability);
      let remove = (now?.remove ?? []).filter((c) => c !== req.capability);
      if (req.enabled && !given.includes(req.capability)) add = [...add, req.capability];
      if (!req.enabled && given.includes(req.capability)) remove = [...remove, req.capability];
      if (add.length === 0 && remove.length === 0) changes.delete(key);
      else changes.set(key, { source: req.source, model: req.model, add, remove });
      return delay(catalog());
    },
  };
}
