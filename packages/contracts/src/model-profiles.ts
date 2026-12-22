import { z } from "zod";
import { ApiProvider } from "./connections";
import { MediaKind, MediaModelSource } from "./media";

/**
 * Capabilities and model profiles (`docs/foundation.md` §5).
 *
 * A model is named by its **source** and its id. The source is a CLI's own sign-in
 * (`sign-in:<providerId>`), an API-key connection (`connection:<connectionId>`), or a media
 * engine (`media:<kind>:<engine>`). Its
 * capabilities come from three places: probing (`code-agent` for a CLI's own models, and for a
 * connection model that passed the tool-call check), the active profile's `tags`, and the
 * owner's own changes. The profile's `allow` rules say which models may be used for each
 * capability. No model name is written into Agent Rishi (§4.2): profiles name them by pattern.
 */

/** What a model can do (§5). */
export const Capability = z.enum([
  "code-agent",
  "reasoning",
  "chat",
  "indic",
  ...MediaKind.options,
  "utility",
]);
export type Capability = z.infer<typeof Capability>;
export const CAPABILITIES: readonly Capability[] = Capability.options;

/** Where a capability came from. */
export const CapabilityOrigin = z.enum(["probe", "profile", "owner"]);
export type CapabilityOrigin = z.infer<typeof CapabilityOrigin>;

/** A source that can start a session: a CLI sign-in or API-key connection. */
export const SessionModelSource = z
  .string()
  .regex(/^(?:sign-in:[a-z][a-z0-9-]{0,63}|connection:con_[0-9a-f]{32})$/);

/** A source in the model catalog, including server-managed media engines. */
export const ModelSource = z.union([SessionModelSource, MediaModelSource]);
export type ModelSource = z.infer<typeof ModelSource>;

export const signInSource = (providerId: string): ModelSource => `sign-in:${providerId}`;
export const connectionSource = (connectionId: string): ModelSource => `connection:${connectionId}`;

/**
 * Which sources a profile rule covers: `*` (any), `sign-in` (any CLI's own sign-in),
 * `sign-in:<providerId>`, an API provider such as `anthropic` or `sarvam-ai` (any connection
 * to it), `connection:<name>` (one connection by its unique name), or a media engine
 * (`media:<kind>:<engine>`).
 */
export const ProfileSourcePattern = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (v) =>
      v === "*" ||
      v === "sign-in" ||
      /^sign-in:[a-z][a-z0-9-]{0,63}$/.test(v) ||
      /^connection:.{1,100}$/.test(v) ||
      ApiProvider.safeParse(v).success ||
      MediaModelSource.safeParse(v).success,
    'Use "*", "sign-in", "sign-in:<cli>", an API provider, "connection:<name>", or "media:<kind>:<engine>"',
  );

/**
 * A model id, or a pattern where `*` is any run of characters and `?` any one character. No
 * spaces or commas (model ids have none), so a list of them reads back as it was written.
 */
export const ProfileModelPattern = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !/[\s,]/.test(v), "A model pattern has no spaces or commas");

/**
 * Models from some sources. `baseUrl` holds a connection's rule (by name or provider) to
 * connections at that address: a name and a provider are what the user of the install typed.
 */
export const ProfileRule = z
  .strictObject({
    source: ProfileSourcePattern,
    baseUrl: z
      .url({ protocol: /^https?$/ })
      .max(2000)
      .optional(),
    models: z.array(ProfileModelPattern).min(1).max(200),
  })
  .refine(
    (r) =>
      r.baseUrl === undefined ||
      r.source.startsWith("connection:") ||
      ApiProvider.safeParse(r.source).success,
    { message: "Only a rule for a connection or an API provider has a baseUrl", path: ["baseUrl"] },
  );
export type ProfileRule = z.infer<typeof ProfileRule>;

const Rules = z.array(ProfileRule).max(200);

/**
 * A model profile (§5), as written in `<home>/profiles/<name>.yaml`.
 * - `allow`: the models that may be used for each capability (`"*"`: every capability). A
 *   capability with no rule allows nothing.
 * - `tags`: capabilities given to models, besides probing and the owner's own changes.
 */
export const ModelProfile = z.strictObject({
  version: z.literal(1),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(1000).optional(),
  allow: z.partialRecord(z.union([z.literal("*"), Capability]), Rules).default({}),
  tags: z.partialRecord(Capability, Rules).default({}),
});
export type ModelProfile = z.infer<typeof ModelProfile>;

/** The built-in profile, used when none is chosen: every model, for every capability, no tags. */
export const BUILT_IN_PROFILE: ModelProfile = {
  version: 1,
  name: "Built-in: everything",
  description: "Allows every model of every CLI sign-in, connection and media engine.",
  allow: { "*": [{ source: "*", models: ["*"] }] },
  tags: {},
};

/** A profile file's name: its file is `<home>/profiles/<name>.yaml`. */
export const ProfileName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export type ProfileName = z.infer<typeof ProfileName>;

/** One profile, as Settings lists it. */
export const ProfileInfo = z.strictObject({
  /** The file's name; null for the built-in profile. */
  name: ProfileName.nullable(),
  /** Its `name` inside the file, or the file's name when it can't be read. */
  label: z.string(),
  description: z.string().nullable(),
  /** Why it can't be used, in words; null when it is fine. */
  error: z.string().nullable(),
});
export type ProfileInfo = z.infer<typeof ProfileInfo>;

/** `GET /api/models/profiles`. */
export const ModelProfilesResponse = z.strictObject({
  /** `settings.models.profile`: the chosen file's name, or null for the built-in profile. */
  active: z.string().nullable(),
  /** The chosen profile; when it has an error, nothing is allowed until it is fixed. */
  activeProfile: ProfileInfo,
  builtIn: ProfileInfo,
  /** The files in `dir`. */
  profiles: z.array(ProfileInfo),
  /** Where profile files live. */
  dir: z.string(),
  /** The OS administrator controls the active profile. Older servers omit this. */
  locked: z.literal(true).optional(),
});
export type ModelProfilesResponse = z.infer<typeof ModelProfilesResponse>;

/**
 * `GET /api/models/profiles/:name`: one profile file for editing (F7c). `profile` is null when
 * the file can't be used; `error` says why and `text` is what it holds, to fix it by hand.
 * `digest` names the content read, so a save made on it is refused if the file changed since.
 */
export const ProfileFile = z.strictObject({
  name: ProfileName,
  profile: ModelProfile.nullable(),
  error: z.string().nullable(),
  text: z.string(),
  digest: z.string(),
});
export type ProfileFile = z.infer<typeof ProfileFile>;

/**
 * `PUT /api/models/profiles/:name`: save a profile. `create`: make a new file, refused if one
 * has the name. Otherwise `digest` must name the content the change was made on (from
 * `ProfileFile`), so another edit isn't overwritten. Comments outside the rules are kept.
 */
export const SaveProfileRequest = z.strictObject({
  profile: ModelProfile,
  create: z.boolean().default(false),
  digest: z.string().optional(),
});
export type SaveProfileRequest = z.input<typeof SaveProfileRequest>;

/**
 * The owner's own change to one model's capabilities (Settings › Models), on top of probing and
 * the profile: capabilities added, and ones taken away.
 */
export const ModelCapabilityChange = z.strictObject({
  source: ModelSource,
  model: z.string().min(1).max(200),
  add: z.array(Capability).max(CAPABILITIES.length),
  remove: z.array(Capability).max(CAPABILITIES.length),
});
export type ModelCapabilityChange = z.infer<typeof ModelCapabilityChange>;

/**
 * `PUT /api/models/capabilities`: turn one capability of one model on or off. The server works
 * out the owner's change from what probing and the profile give now, so a toggle never pins
 * what they give, and two toggles never undo each other.
 */
export const SetModelCapabilityRequest = z.strictObject({
  source: ModelSource,
  model: z.string().min(1).max(200),
  capability: Capability,
  enabled: z.boolean(),
});
export type SetModelCapabilityRequest = z.infer<typeof SetModelCapabilityRequest>;

/** One model in the catalog, with what it can do and what the profile allows it for. */
export const CatalogModel = z.strictObject({
  source: ModelSource,
  /** The sign-in's CLI or the connection's name. */
  sourceLabel: z.string(),
  model: z.string(),
  name: z.string().nullable(),
  capabilities: z.array(Capability),
  /** Where each of its capabilities came from. */
  origins: z.partialRecord(Capability, z.array(CapabilityOrigin)),
  /** Capabilities the owner took away from it. */
  removed: z.array(Capability),
  /** Capabilities the active profile allows it for. */
  allowed: z.array(Capability),
});
export type CatalogModel = z.infer<typeof CatalogModel>;

/** `GET /api/models/catalog`: every known model, under the active profile. */
export const ModelCatalog = z.strictObject({
  profile: ProfileInfo,
  models: z.array(CatalogModel),
  /** Things worth knowing, such as a connection name two connections share. */
  warnings: z.array(z.string()),
});
export type ModelCatalog = z.infer<typeof ModelCatalog>;
