import type {
  Connection,
  ModelCatalog,
  ModelProfilesResponse,
  ProviderInfo,
  SetModelCapabilityRequest,
  Settings,
} from "@agent-rishi/contracts";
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
  settings: { get(): Settings; update(patch: { models: Partial<Settings["models"]> }): Settings };
  providers: () => readonly ProviderInfo[];
  connections: () => readonly Connection[];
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
    this.store = new ProfileStore(deps.profilesDir);
  }

  /** The profile in use now (`settings.models.profile`), read afresh. */
  activeProfile(): LoadedProfile {
    return this.store.active(this.deps.settings.get().models.profile);
  }

  profiles(): ModelProfilesResponse {
    return {
      active: this.deps.settings.get().models.profile,
      activeProfile: this.activeProfile().info,
      builtIn: this.store.builtIn().info,
      profiles: this.store.list(),
      dir: this.store.folder,
    };
  }

  catalog(): ModelCatalog {
    return buildCatalog(this.input());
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
      settings: this.deps.settings.get(),
      profile: this.activeProfile(),
    };
  }
}
