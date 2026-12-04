import {
  type Capability,
  type Connection,
  connectionFacts,
  type ManagedModelProfile,
  type ModelCatalog,
  type ModelPolicyResponse,
  type ModelProfilesResponse,
  mediaModelSource,
  mediaSourceKind,
  namedDefault,
  type ProfileFile,
  type ProviderInfo,
  profileAllows,
  RoutedRole,
  RouteList,
  type SaveProfileRequest,
  type SetModelCapabilityRequest,
  type Settings,
  type SettingsPatch,
  Settings as SettingsSchema,
  type SourceFacts,
} from "@agent-rishi/contracts";
import type { MediaEngineDescriptor } from "@agent-rishi/providers";
import { deepMerge } from "../../settings-store";
import { ServiceError } from "../errors";

/** A model to check: a CLI and model (null: its default), on a connection or its own sign-in. */
export interface ModelTarget {
  provider: string;
  model: string | null | undefined;
  connectionId?: string | null;
}

/** The id the pickers use for "the CLI's own default model" (`util/model.ts` in providers). */
const DEFAULT_MODEL_ID = "default";

/** A model id that names a model, or null for the CLI's own default. */
export function explicitModelId(model: string | null | undefined): string | null {
  const id = model?.trim();
  return id && id !== DEFAULT_MODEL_ID ? id : null;
}

const CAPABILITY_WORDS: Record<Capability, string> = {
  "code-agent": "agent sessions",
  reasoning: "reasoning",
  chat: "chat",
  indic: "Indian languages",
  speech: "speech",
  image: "images",
  video: "video",
  utility: "the utility model",
};

import {
  buildCatalog,
  type CatalogInput,
  capabilityChanges,
  catalogWithBase,
  changeKey,
} from "./catalog";
import { type LoadedProfile, ProfileStore } from "./profile";

export interface ModelServiceDeps {
  /** `<home>/profiles`. */
  profilesDir: string;
  managedProfile?: ManagedModelProfile;
  settings: { get(): Settings; update(patch: { models: Partial<Settings["models"]> }): Settings };
  providers: () => readonly ProviderInfo[];
  connections: () => readonly Connection[];
  mediaEngines?: readonly MediaEngineDescriptor[];
  /** Tells listeners the settings changed (`settings.updated`). */
  onSettingsChanged?: (settings: Settings) => void;
}

/**
 * Capabilities and model profiles (`docs/foundation.md` §5): the active profile, the catalog of
 * every known model under it, and the owner's own changes to models' capabilities.
 */
export class ModelService {
  private readonly store: ProfileStore;

  constructor(private readonly deps: ModelServiceDeps) {
    const managed = deps.managedProfile;
    this.store = new ProfileStore(managed?.directory ?? deps.profilesDir, managed ? 0 : undefined);
  }

  /** The profile in use now (`settings.models.profile`), read afresh. */
  activeProfile(): LoadedProfile {
    return this.store.active(
      this.deps.managedProfile?.name ?? this.deps.settings.get().models.profile,
    );
  }

  profiles(): ModelProfilesResponse {
    const activeProfile = this.activeProfile().info;
    const managed = this.deps.managedProfile;
    return {
      active: managed?.name ?? this.deps.settings.get().models.profile,
      activeProfile,
      builtIn: this.store.builtIn().info,
      profiles: managed ? [activeProfile] : this.store.list(),
      ...(managed ? { locked: true } : {}),
      dir: this.store.folder,
    };
  }

  catalog(): ModelCatalog {
    return buildCatalog(this.input());
  }

  /** One profile file, for the editor in Settings › Models (F7c). */
  profileFile(name: string): ProfileFile {
    if (this.deps.managedProfile && name !== this.deps.managedProfile.name) {
      throw new ServiceError(404, "profile_not_found", "Only the managed profile is available");
    }
    return this.store.file(name);
  }

  /** Save a profile file (F7c); see `ProfileStore.save`. */
  saveProfile(name: string, req: SaveProfileRequest): ProfileFile {
    this.assertProfilesEditable();
    return this.store.save(name, req);
  }

  /**
   * Delete a profile file (F7c). Not the one in use: choosing another first keeps the choice
   * from pointing at a file that is gone, which would allow nothing.
   */
  removeProfile(name: string): void {
    this.assertProfilesEditable();
    if (this.deps.settings.get().models.profile === name) {
      throw new ServiceError(
        409,
        "profile_in_use",
        `${name} is the profile in use. Choose another one first, then delete it.`,
      );
    }
    this.store.remove(name);
  }

  private assertProfilesEditable(): void {
    if (this.deps.managedProfile) {
      throw new ServiceError(
        403,
        "profile_locked",
        "The OS administrator manages the model profile",
      );
    }
  }

  /** What the pickers need to follow the profile (`GET /api/models/policy`). */
  policy(): ModelPolicyResponse {
    const { info, profile } = this.activeProfile();
    const connections = this.deps.connections();
    const count = new Map<string, number>();
    for (const c of connections) count.set(c.name, (count.get(c.name) ?? 0) + 1);
    return {
      profile,
      info,
      connections: connections.map((c) => ({
        id: c.id,
        provider: c.provider,
        uniqueName: count.get(c.name) === 1 ? c.name : null,
      })),
    };
  }

  /**
   * Why the profile doesn't allow a model for a capability, in words, or null when it does
   * (`docs/foundation.md` §5). `model` null or `"default"` is the CLI's own default: the one it
   * names, else allowed only when the profile allows every model of that source. A connection
   * no longer known is refused.
   */
  refusal(
    target: ModelTarget,
    capability: Capability,
    opts: {
      /** The CLI's default isn't the one it names (the utility model's own): never resolve it. */
      unnamedDefault?: boolean;
      /** Check against this profile name instead of the one in use (a settings change). */
      profile?: string | null;
    } = {},
  ): string | null {
    const { info, profile } =
      opts.profile !== undefined && !this.deps.managedProfile
        ? this.store.active(opts.profile)
        : this.activeProfile();
    const label = info.name ? `"${info.label}"` : "the built-in profile";
    if (info.error) {
      const next = this.deps.managedProfile
        ? "Ask your administrator to restore the model profile."
        : "Fix it, or choose another profile in Settings › Models.";
      return `The model profile ${info.name ?? ""} has an error, so it allows no model: ${info.error}. ${next}`;
    }
    const model = explicitModelId(target.model);
    let facts: SourceFacts;
    let defaultModel: string | null = null;
    if (target.connectionId) {
      const policy = this.policy().connections.find((c) => c.id === target.connectionId);
      if (!policy) return "The session's connection is gone";
      facts = connectionFacts(policy);
    } else {
      facts = { kind: "sign-in", id: target.provider };
      if (!opts.unnamedDefault) {
        const provider = this.deps.providers().find((p) => p.id === target.provider);
        defaultModel = provider ? namedDefault(provider.models) : null;
      }
    }
    if (profileAllows(profile, facts, model, capability, defaultModel)) return null;
    const what = model ?? defaultModel ?? `${target.provider}'s default model`;
    const next = this.deps.managedProfile
      ? "Choose a model allowed by your department profile."
      : "Pick a model it allows, or change the profile in Settings › Models.";
    return `${what} isn't allowed for ${CAPABILITY_WORDS[capability]} by the model profile ${label}. ${next}`;
  }

  /** Engine-backed media must match its capability, the owner's override and the active profile. */
  mediaRefusal(engine: MediaEngineDescriptor, requestedModel?: string): string | null {
    const source = mediaModelSource(engine.kind, engine.id);
    const model = requestedModel ?? engine.defaultModel;
    const { info, profile } = this.activeProfile();
    if (info.error) return `The active model profile has an error: ${info.error}`;
    const changes = capabilityChanges(this.deps.settings.get());
    if (changes.get(changeKey(source, model || "default"))?.remove.includes(engine.kind)) {
      return `${engine.label} has ${engine.kind} disabled in Settings › Models.`;
    }
    if (profileAllows(profile, { kind: "media", id: source }, model || null, engine.kind)) {
      return null;
    }
    const name = model ? `${engine.label} (${model})` : engine.label;
    return `${name} is not allowed for ${engine.kind} by the model profile "${info.label}".`;
  }

  /** Throw `model_not_allowed` when the profile doesn't allow the model (see `refusal`). */
  assertAllowed(target: ModelTarget, capability: Capability = "code-agent"): void {
    const why = this.refusal(target, capability);
    if (why) throw new ServiceError(403, "model_not_allowed", why);
  }

  /**
   * Refuse a settings change that sets a role's or the utility model's provider or model to one
   * the profile doesn't allow, judged on the settings as they would be, with the profile they
   * would have (a change may set both). Only what the change touches is judged, so an old choice
   * a new profile no longer allows can still be read, and other settings changed; a role whose
   * provider is `auto` is judged when its session starts.
   */
  assertSettingsPatch(current: Settings, patch: SettingsPatch): void {
    // A routing list (§6) is read loosely from the file, so a change is held to the schema here:
    // an entry that doesn't parse would otherwise be dropped, and the list quietly shortened.
    const routing = (patch as { routing?: unknown }).routing;
    if (routing !== undefined) {
      const roles = new Set<string>(RoutedRole.options);
      const shape =
        routing !== null && typeof routing === "object" && !Array.isArray(routing)
          ? Object.keys(routing).find((k) => !roles.has(k))
          : "";
      if (shape !== undefined) {
        throw new ServiceError(
          400,
          "invalid_routing",
          "Routing is set per role: orchestrator, pm, agent or utility, each a list",
        );
      }
    }
    for (const role of RoutedRole.options) {
      const list = (patch as { routing?: Partial<Record<string, unknown>> }).routing?.[role];
      if (list === undefined) continue;
      const parsed = RouteList.safeParse(list);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new ServiceError(
          400,
          "invalid_routing",
          `The ${role === "pm" ? "PM" : role}'s routing list isn't valid: ${issue?.message ?? "invalid"}`,
        );
      }
    }
    // A newly chosen profile must be a file in the folder (one deleted from another tab, say);
    // the built-in one, or keeping the name already chosen, is always accepted, so a profile
    // that went missing can still be moved away from.
    const chosen = patch.models?.profile;
    if (chosen !== undefined) this.assertProfilesEditable();
    if (
      typeof chosen === "string" &&
      chosen !== current.models.profile &&
      !this.store.has(chosen)
    ) {
      throw new ServiceError(
        404,
        "profile_not_found",
        `There is no profile file named ${chosen}. Pick one from the list again.`,
      );
    }
    const parsed = SettingsSchema.safeParse(deepMerge(current, patch));
    if (!parsed.success) return; // The update itself refuses it, with the reason.
    const next = parsed.data;
    const profile = next.models.profile;
    for (const role of ["orchestrator", "pm", "agent"] as const) {
      const touched = patch.providers?.[role];
      const chosen = next.providers[role];
      // Only a change of provider or model is judged: an effort change on an old choice isn't.
      const setsModel = touched && (touched.provider !== undefined || touched.model !== undefined);
      if (!setsModel || chosen.provider === "auto") continue;
      const why = this.refusal({ provider: chosen.provider, model: chosen.model }, "code-agent", {
        profile,
      });
      if (why) throw new ServiceError(403, "model_not_allowed", why);
    }
    const utility = next.utilityModel;
    if (
      patch.utilityModel &&
      (patch.utilityModel.provider !== undefined || patch.utilityModel.model !== undefined) &&
      utility.provider !== "auto"
    ) {
      const why = this.refusal({ provider: utility.provider, model: utility.model }, "utility", {
        profile,
        unnamedDefault: true,
      });
      if (why) throw new ServiceError(403, "model_not_allowed", why);
    }
  }

  /**
   * Turn one capability of one model on or off, worked out on the server from what probing and
   * the profile give it now, in one synchronous step (so two toggles, from two tabs, both
   * count). Turning on clears a removal, and adds the owner's own only when nothing else gives
   * it; turning off drops the owner's own, and records a removal only when something else gives
   * it. So a toggle back to what the profile says leaves no change behind, and switching
   * profiles later isn't held back by an old toggle.
   */
  setCapability(req: SetModelCapabilityRequest): ModelCatalog {
    const kind = mediaSourceKind(req.source);
    if (kind && kind !== req.capability) {
      throw new ServiceError(
        400,
        "invalid_media_capability",
        "A media engine only serves its kind.",
      );
    }
    const input = this.input();
    const key = changeKey(req.source, req.model);
    const given = catalogWithBase(input).base.get(key) ?? [];
    const changes = capabilityChanges(input.settings);
    const now = changes.get(key);
    const c = req.capability;
    let add = (now?.add ?? []).filter((x) => x !== c);
    let remove = (now?.remove ?? []).filter((x) => x !== c);
    if (req.enabled && !given.includes(c)) add = [...add, c];
    if (!req.enabled && given.includes(c)) remove = [...remove, c];
    if (add.length === 0 && remove.length === 0) changes.delete(key);
    else changes.set(key, { source: req.source, model: req.model, add, remove });
    const next = this.deps.settings.update({ models: { capabilities: [...changes.values()] } });
    this.deps.onSettingsChanged?.(next);
    return this.catalog();
  }

  private input(): CatalogInput {
    return {
      providers: this.deps.providers(),
      connections: this.deps.connections(),
      mediaEngines: this.deps.mediaEngines,
      settings: this.deps.settings.get(),
      profile: this.activeProfile(),
    };
  }
}
