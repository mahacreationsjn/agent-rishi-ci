import { z } from "zod";
import { ApiProvider } from "./connections";
import { type Capability, ModelProfile, ProfileInfo, type ProfileRule } from "./model-profiles";

/**
 * Evaluating a model profile (`docs/foundation.md` §5): which models a profile allows and tags.
 * Pure, so the server (which enforces it) and the web (whose pickers follow it) decide alike.
 */

/** What a rule's source is matched against. */
export interface SourceFacts {
  kind: "sign-in" | "connection" | "media";
  /** The CLI or connection ID, or the full source name for a media engine. */
  id: string;
  /** A connection's provider. */
  provider?: ApiProvider;
  /** A connection's name, when no other connection has it. */
  uniqueName?: string;
  /** A connection's address. */
  baseUrl?: string | null;
  /** See `PolicyConnection.needsAddress`. */
  needsAddress?: PolicyConnection["needsAddress"];
}

/** Whether two base URLs are one address, whatever their case and closing slashes. */
function sameAddress(a: string, b: string): boolean {
  const plain = (url: string) => new URL(url).href.replace(/\/+$/, "");
  try {
    return plain(a) === plain(b);
  } catch {
    return false;
  }
}

/** Whether a rule, whose source covers a connection, also holds for the connection's address. */
function addressMatches(rule: ProfileRule, source: SourceFacts): boolean {
  if (source.kind !== "connection" || rule.source === "*") return true;
  if (rule.baseUrl) return !!source.baseUrl && sameAddress(rule.baseUrl, source.baseUrl);
  if (source.needsAddress === "by-name") return !rule.source.startsWith("connection:");
  return source.needsAddress !== "always";
}

/** Whether a rule's `source` covers a model's source. */
export function sourceMatches(pattern: string, source: SourceFacts): boolean {
  if (pattern === "*") return true;
  if (pattern === "sign-in") return source.kind === "sign-in";
  if (source.kind === "media") return source.id === pattern;
  if (pattern.startsWith("sign-in:")) {
    return source.kind === "sign-in" && pattern.slice("sign-in:".length) === source.id;
  }
  if (pattern.startsWith("connection:")) {
    const name = pattern.slice("connection:".length);
    return source.kind === "connection" && source.uniqueName === name;
  }
  return source.kind === "connection" && source.provider === pattern;
}

/**
 * Whether a model id matches a pattern: `*` is any run of characters, `?` any one, everything
 * else itself; case is ignored. No regular expression: the classic two-pointer wildcard match,
 * which goes back only to the last `*`, so its work stays within pattern length × id length
 * whatever the pattern.
 */
export function modelMatches(pattern: string, model: string): boolean {
  const p = [...pattern.toLowerCase()];
  const s = [...model.toLowerCase()];
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < s.length) {
    if (i < p.length && (p[i] === "?" || (p[i] !== "*" && p[i] === s[j]))) {
      i++;
      j++;
    } else if (i < p.length && p[i] === "*") {
      star = i++;
      mark = j;
    } else if (star >= 0) {
      i = star + 1;
      j = ++mark;
    } else {
      return false;
    }
  }
  while (i < p.length && p[i] === "*") i++;
  return i === p.length;
}

const covers = (rule: ProfileRule, source: SourceFacts) =>
  sourceMatches(rule.source, source) && addressMatches(rule, source);

function ruleMatches(rule: ProfileRule, source: SourceFacts, model: string): boolean {
  return covers(rule, source) && rule.models.some((p) => modelMatches(p, model));
}

function rulesFor(profile: ModelProfile, capability: Capability): ProfileRule[] {
  return [...(profile.allow["*"] ?? []), ...(profile.allow[capability] ?? [])];
}

/** The capabilities a profile allows a model for. */
export function allowedFor(
  profile: ModelProfile,
  source: SourceFacts,
  model: string,
  capabilities: readonly Capability[],
): Capability[] {
  return capabilities.filter((c) =>
    rulesFor(profile, c).some((r) => ruleMatches(r, source, model)),
  );
}

/** The capabilities a profile's `tags` give a model. */
export function taggedWith(
  profile: ModelProfile,
  source: SourceFacts,
  model: string,
  capabilities: readonly Capability[],
): Capability[] {
  return capabilities.filter((c) =>
    (profile.tags[c] ?? []).some((r) => ruleMatches(r, source, model)),
  );
}

/**
 * Whether a profile allows **every** model of a source for a capability: a rule for the source
 * whose models include `*`. What a model that isn't known in advance (a CLI's own default, when
 * it doesn't say which it is) is held to.
 */
export function allowsEveryModel(
  profile: ModelProfile,
  source: SourceFacts,
  capability: Capability,
): boolean {
  return rulesFor(profile, capability).some(
    (r) => covers(r, source) && r.models.some((m) => m.trim() === "*"),
  );
}

/**
 * Whether a profile allows a model, or a CLI's own default when `model` is null: the default
 * the CLI names (`defaultModel`) if it does, else only if the profile allows every model of the
 * source.
 */
export function profileAllows(
  profile: ModelProfile,
  source: SourceFacts,
  model: string | null,
  capability: Capability,
  defaultModel?: string | null,
): boolean {
  const id = model ?? defaultModel ?? null;
  if (id === null) return allowsEveryModel(profile, source, capability);
  return allowedFor(profile, source, id, [capability]).length > 0;
}

/**
 * The model a CLI names as its default (`isDefault`), or null when it names none: an entry whose
 * id is the pickers' `"default"` stands for "whatever the CLI picks", which names nothing.
 */
export function namedDefault(
  models: readonly { id: string; isDefault?: boolean | undefined }[],
): string | null {
  const id = models.find((m) => m.isDefault)?.id.trim();
  return id && id !== "default" ? id : null;
}

/** A connection, as a profile rule sees it. */
export const PolicyConnection = z.strictObject({
  id: z.string(),
  provider: ApiProvider,
  /** Its name, unless another connection has it too (then a rule by name matches neither). */
  uniqueName: z.string().nullable(),
  /** Its address, also when it is the provider's own. Older servers omit this. */
  baseUrl: z.string().nullable().optional(),
  /**
   * Under a profile the OS administrator manages, a rule must give the connection's address
   * (`ProfileRule.baseUrl`) to cover it: `always`, or only when it goes by the connection's name,
   * since a provider's name does stand for the provider's own address.
   */
  needsAddress: z.enum(["by-name", "always"]).optional(),
});
export type PolicyConnection = z.infer<typeof PolicyConnection>;

/**
 * `GET /api/models/policy`: what the pickers need to follow the profile. `profile` is the one
 * in use as it applies: one that can't be read comes as a profile that allows nothing.
 */
export const ModelPolicyResponse = z.strictObject({
  profile: ModelProfile,
  info: ProfileInfo,
  connections: z.array(PolicyConnection),
});
export type ModelPolicyResponse = z.infer<typeof ModelPolicyResponse>;

/** The source facts of a connection from the policy's list. */
export function connectionFacts(c: PolicyConnection): SourceFacts {
  return {
    kind: "connection",
    id: c.id,
    provider: c.provider,
    ...(c.uniqueName !== null ? { uniqueName: c.uniqueName } : {}),
    ...(c.baseUrl ? { baseUrl: c.baseUrl } : {}),
    ...(c.needsAddress ? { needsAddress: c.needsAddress } : {}),
  };
}
