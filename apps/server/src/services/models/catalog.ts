import {
  CAPABILITIES,
  type Capability,
  type CapabilityOrigin,
  type CatalogModel,
  type Connection,
  connectionSource,
  type ModelCapabilityChange,
  ModelCapabilityChange as ModelCapabilityChangeSchema,
  type ModelCatalog,
  type ProviderInfo,
  type Settings,
  signInSource,
} from "@agent-rishi/contracts";
import { allowedFor, type LoadedProfile, type SourceFacts, taggedWith } from "./profile";

/**
 * Every model Agent Rishi knows, with what it can do and what the active profile allows it for
 * (`docs/foundation.md` §5): each CLI's own models (its list and the ids added by hand in the
 * picker), and each connection's.
 *
 * A model's capabilities are probing (`code-agent` for a CLI's own models, made for it, and for
 * a connection model that passed the tool-call check), then the profile's tags, then the
 * owner's own changes: added ones join, removed ones go, whatever gave them.
 */

export interface CatalogInput {
  /** The runner's providers (CLI sign-ins) and their models. */
  providers: readonly ProviderInfo[];
  connections: readonly Connection[];
  settings: Settings;
  profile: LoadedProfile;
}

/** The owner's changes that parse, by source and model; a later entry for a model wins. */
export function capabilityChanges(settings: Settings): Map<string, ModelCapabilityChange> {
  const out = new Map<string, ModelCapabilityChange>();
  for (const entry of settings.models.capabilities) {
    const parsed = ModelCapabilityChangeSchema.safeParse(entry);
    if (parsed.success) out.set(changeKey(parsed.data.source, parsed.data.model), parsed.data);
  }
  return out;
}

export const changeKey = (source: string, model: string) => `${source}\n${model}`;

/** Connection names held by exactly one connection (a rule names a connection by name). */
function uniqueNames(connections: readonly Connection[]): {
  unique: Set<string>;
  shared: Set<string>;
} {
  const count = new Map<string, number>();
  for (const c of connections) count.set(c.name, (count.get(c.name) ?? 0) + 1);
  const unique = new Set<string>();
  const shared = new Set<string>();
  for (const [name, n] of count) (n === 1 ? unique : shared).add(name);
  return { unique, shared };
}

export function buildCatalog(input: CatalogInput): ModelCatalog {
  return catalogWithBase(input).catalog;
}

/**
 * The catalog, and for each model (by `changeKey`) what probing and the profile give it before
 * the owner's changes: what a toggle is worked out from.
 */
export function catalogWithBase(input: CatalogInput): {
  catalog: ModelCatalog;
  base: Map<string, Capability[]>;
} {
  const { profile } = input.profile;
  const changes = capabilityChanges(input.settings);
  const models: CatalogModel[] = [];
  const base = new Map<string, Capability[]>();
  const add = (
    facts: SourceFacts,
    source: string,
    sourceLabel: string,
    model: string,
    name: string | null,
    probed: Capability[],
  ) => {
    const origins: Partial<Record<Capability, CapabilityOrigin[]>> = {};
    const give = (c: Capability, o: CapabilityOrigin) => {
      const list = origins[c] ?? [];
      list.push(o);
      origins[c] = list;
    };
    for (const c of probed) give(c, "probe");
    for (const c of taggedWith(profile, facts, model, CAPABILITIES)) give(c, "profile");
    base.set(
      changeKey(source, model),
      CAPABILITIES.filter((c) => origins[c]),
    );
    const change = changes.get(changeKey(source, model));
    for (const c of change?.add ?? []) give(c, "owner");
    const removed = CAPABILITIES.filter((c) => change?.remove.includes(c));
    for (const c of removed) delete origins[c];
    models.push({
      source: source as CatalogModel["source"],
      sourceLabel,
      model,
      name,
      capabilities: CAPABILITIES.filter((c) => origins[c]),
      origins,
      removed,
      allowed: allowedFor(profile, facts, model, CAPABILITIES),
    });
  };

  for (const provider of input.providers) {
    const facts: SourceFacts = { kind: "sign-in", id: provider.id };
    const label = `${provider.displayName} sign-in`;
    const seen = new Set<string>();
    for (const m of provider.models) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      add(facts, signInSource(provider.id), label, m.id, m.label || null, ["code-agent"]);
    }
    for (const m of input.settings.models.custom[provider.id] ?? []) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      add(facts, signInSource(provider.id), label, m.id, m.label ?? null, ["code-agent"]);
    }
  }

  const names = uniqueNames(input.connections);
  for (const c of input.connections) {
    const facts: SourceFacts = {
      kind: "connection",
      id: c.id,
      provider: c.provider,
      ...(names.unique.has(c.name) ? { uniqueName: c.name } : {}),
    };
    for (const m of c.models) {
      const probed: Capability[] = m.toolCheck?.result === "passed" ? ["code-agent"] : [];
      add(facts, connectionSource(c.id), c.name, m.id, m.name, probed);
    }
  }

  const warnings = [...names.shared].map(
    (name) =>
      `Two or more connections are named "${name}", so a profile rule "connection:${name}" matches none of them. Give each its own name.`,
  );
  return { catalog: { profile: input.profile.info, models, warnings }, base };
}
