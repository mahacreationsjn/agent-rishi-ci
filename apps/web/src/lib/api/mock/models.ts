import {
  BUILT_IN_PROFILE,
  CAPABILITIES,
  type Capability,
  type CapabilityOrigin,
  type CatalogModel,
  type ModelCapabilityChange,
  type ModelCatalog,
  type ProfileFile,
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
  let revision = 0;
  const files = new Map<string, ProfileFile>([
    [
      "team",
      {
        name: "team",
        profile: {
          version: 1,
          name: "Team",
          description: "Only what the team agreed on.",
          allow: { "code-agent": [{ source: "sign-in:claude", models: ["demo-*"] }] },
          tags: {},
        },
        error: null,
        text: "version: 1\nname: Team\n",
        digest: "d0",
      },
    ],
    [
      "broken",
      {
        name: "broken",
        profile: null,
        error: "broken.yaml isn't a valid profile at allow: Invalid input",
        text: "version: 1\nname: broken\nallow: 3\n",
        digest: "d-broken",
      },
    ],
  ]);
  const infoOf = (name: string): ProfileInfo => {
    const f = files.get(name);
    return {
      name,
      label: f?.profile?.name ?? name,
      description: f?.profile?.description ?? null,
      error: f?.error ?? null,
    };
  };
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
        profiles: [...files.keys()].sort().map((name) => infoOf(name)),
      }),
    async profileFile(name) {
      const file = files.get(name);
      if (!file) throw new Error(`${name}.yaml isn't in the profiles folder`);
      return delay(file);
    },
    /** As the server does: a new name only once, and a change only on the content read. */
    async saveProfile(name, req) {
      const now = files.get(name);
      if (req.create && now) throw new Error(`A profile named ${name} already exists`);
      if (!req.create && (!now || req.digest !== now.digest)) {
        throw new Error(
          `${name}.yaml changed since it was opened. Open it again to see the change.`,
        );
      }
      const text = JSON.stringify(req.profile);
      revision += 1;
      const file = {
        name,
        profile: { allow: {}, tags: {}, ...req.profile },
        error: null,
        text,
        digest: `d${revision}`,
      };
      files.set(name, file);
      return delay(file);
    },
    async removeProfile(name) {
      if (!files.delete(name)) throw new Error(`${name}.yaml isn't in the profiles folder`);
    },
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
