import {
  type BudgetHold,
  canStayOnModel,
  findModelInfo,
  type InboxItem,
  isReadableModelList,
  type ModelInfo,
  type NewestModelActionRequest,
  type ProviderInfo,
  type Role,
  routeList,
  type Settings,
  supportsNewest,
} from "@agent-rishi/contracts";
import type { Db } from "../../db/client";
import { badRequest, conflict } from "../errors";
import type { InboxService } from "../inbox-service";
import type { RunnerPort } from "../runner-port";
import { billingFromAuthMethod } from "../usage/billing";
import {
  evaluateNewestModel,
  fallbackModelForTarget,
  type NewestModelDecision,
  type RoleModelStateRow,
} from "./newest-model-eval";
import { readPendingModelUpdate } from "./newest-model-pending";
import { RoleModelStateStore } from "./newest-model-store";

const ROLES: readonly Role[] = ["orchestrator", "pm", "agent"];

export interface NewestModelServiceDeps {
  db: Db;
  inbox: InboxService;
  settings: {
    get(): Settings;
    update(patch: { providers: Partial<Settings["providers"]> }): Settings;
  };
  runner: RunnerPort;
  /** Resolve the runner port for a remote `targetKey` (never returns the home runner). */
  runnerForTarget?: (targetKey: string) => RunnerPort | undefined;
  /** Provider authMethod lookup for CLI sign-in vs API-key billing. */
  authMethod?: (provider: string) => string | null;
  /** Whether the model profile refuses a target model for `code-agent`. */
  refusal: (provider: string, model: string) => string | null;
  /** Budget holds for a `(role, provider, model, projectId)`. */
  budgetHolds?: (input: {
    role: Role;
    provider: string;
    model: string | null;
    projectId: string | null;
  }) => readonly BudgetHold[];
  /** Notify UI clients after a settings change (`settings.updated`). */
  onSettingsChanged?: (settings: Settings) => void;
  now?: () => string;
  log?: (message: string) => void;
}

/** Snapshot signature of a provider's model list so unchanged broadcasts do no work. */
function listSignature(models: readonly ModelInfo[]): string {
  return JSON.stringify(
    models.map((m) => [m.id, m.resolvedId ?? null, Boolean(m.isDefault), m.cost ?? null]),
  );
}

/**
 * One canonical target key per runner everywhere: `"local"` for the home runner, and the remote
 * runner's own `runnerId()` for WSL/SSH targets.
 */
export function runnerTargetKey(runner: RunnerPort): string {
  if (!runner.remote) return "local";
  return runner.runnerId() || "remote";
}

/**
 * Tracks each role's **Newest** model per `(role, provider, targetKey)` without mutating running
 * sessions. Posts deduplicated Inbox messages when a model changes, is offered (API-key or cost
 * escalation), or is refused by a rule specific to the new model.
 */
export class NewestModelService {
  private readonly store: RoleModelStateStore;
  private readonly lastLists = new Map<string, string>();
  private readonly wasReady = new Set<string>();

  constructor(private readonly deps: NewestModelServiceDeps) {
    this.store = new RoleModelStateStore(deps.db);
  }

  private nowIso(): string {
    return this.deps.now?.() ?? new Date().toISOString();
  }

  getState(role: Role, provider: string, targetKey = "local"): RoleModelStateRow | null {
    return this.store.get(role, provider, targetKey);
  }

  /** Record a model that actually started or ran on `targetKey` (only for `followNewest`). */
  recordWorkingModel(
    role: Role,
    provider: string,
    targetKey: string,
    model: string | null | undefined,
  ): void {
    if (!model) return;
    const prev = this.store.get(role, provider, targetKey);
    if (prev?.lastWorkingModel === model) return;
    this.store.save({
      role,
      provider,
      targetKey,
      aliasKey: prev?.aliasKey ?? null,
      trackedModel: prev?.trackedModel ?? null,
      trackedCost: prev?.trackedCost ?? null,
      lastWorkingModel: model,
      pendingOfferModel: prev?.pendingOfferModel ?? null,
      deferredByBudget: prev?.deferredByBudget ?? false,
      lastNotifiedKey: prev?.lastNotifiedKey ?? null,
      updatedAt: this.nowIso(),
    });
  }

  /** Called when runner provider lists arrive/change or when the runner connects. */
  onProvidersUpdated(
    providers: readonly ProviderInfo[],
    opts: { targetKey?: string; ready?: boolean } = {},
  ): void {
    const targetKey = opts.targetKey ?? "local";
    for (const p of providers) {
      const key = `${targetKey}\n${p.id}`;
      const sig = listSignature(p.models);
      const changed = this.lastLists.get(key) !== sig;
      const becameReady = opts.ready === true && !this.wasReady.has(key);
      if (opts.ready) this.wasReady.add(key);
      else if (opts.ready === false) this.wasReady.delete(key);
      if (!changed && !becameReady) continue;
      this.lastLists.set(key, sig);
      for (const role of ROLES) {
        this.evaluateRole(role, p.id, p.models, { targetKey });
      }
    }
  }

  /** Called when a provider's readiness flips to ready (e.g. after sign-in or setup check). */
  onProviderReady(providerId: string, models?: readonly ModelInfo[], targetKey = "local"): void {
    const list =
      models ?? this.deps.runner.providers().find((p) => p.id === providerId)?.models ?? [];
    for (const role of ROLES) {
      this.evaluateRole(role, providerId, list, { targetKey });
    }
  }

  /** Called after explicit `PATCH /api/settings`: enabling Newest establishes baseline silently. */
  onSettingsChanged(before: Settings["providers"], after: Settings["providers"]): void {
    for (const role of ROLES) {
      const prev = before[role];
      const next = after[role];
      if (!next.followNewest || next.provider === "auto") continue;
      const newlyEnabled =
        !prev.followNewest || prev.provider !== next.provider || prev.model !== next.model;
      const models = this.deps.runner.providers().find((p) => p.id === next.provider)?.models ?? [];
      if (
        next.model &&
        next.model !== "default" &&
        isReadableModelList(models) &&
        !supportsNewest(models, next.model)
      ) {
        const updated = this.deps.settings.update({
          providers: { [role]: { ...next, followNewest: false } },
        });
        this.deps.onSettingsChanged?.(updated);
        continue;
      }
      this.evaluateRole(role, next.provider, models, {
        targetKey: "local",
        isFirstEnable: newlyEnabled,
      });
    }
  }

  /** Re-evaluate any role previously deferred by a shared budget hold. */
  onBudgetChanged(): void {
    for (const row of this.store.deferredLocal()) {
      const models = this.deps.runner.providers().find((p) => p.id === row.provider)?.models ?? [];
      this.evaluateRole(row.role, row.provider, models, { targetKey: row.targetKey });
    }
  }

  /** Resolve the model a **new** session should start on for a role configured with `followNewest`. */
  resolveForNewSession(input: {
    role: Role;
    provider: string;
    models: readonly ModelInfo[];
    targetKey: string;
    projectId: string | null;
    projectDefaultOverrides?: boolean;
    hasConnection?: boolean;
  }): string | null {
    const decision = this.evaluateRole(input.role, input.provider, input.models, {
      targetKey: input.targetKey,
      projectId: input.projectId,
      projectDefaultOverrides: input.projectDefaultOverrides,
      hasConnection: input.hasConnection,
    });
    if (decision.action !== "baseline" && decision.blockedReason) {
      throw conflict(decision.blockedReason, "newest_model_waiting");
    }
    return decision.effectiveModel;
  }

  /** Guard right before starting a session on a runner: never send an unlisted or blocked model. */
  guardLaunchModel(input: {
    role: Role;
    provider: string;
    models: readonly ModelInfo[];
    targetKey: string;
    currentModel: string | null;
  }): string | null {
    const state = this.store.get(input.role, input.provider, input.targetKey);
    const setting = this.deps.settings.get().providers[input.role];
    if (!isReadableModelList(input.models)) {
      if (setting.followNewest && setting.provider === input.provider) {
        const pending = readPendingModelUpdate(
          this.deps.inbox,
          input.role,
          input.provider,
          input.targetKey,
          state,
        );
        const decision = this.evalFor(input.role, input.provider, input.models, {
          targetKey: input.targetKey,
          state,
          pending,
        });
        if (decision.action !== "baseline" && decision.blockedReason) {
          throw conflict(decision.blockedReason, "newest_model_waiting");
        }
        const aliasKey = setting.model && setting.model !== "default" ? setting.model : null;
        if (pending && (state?.aliasKey ?? null) === aliasKey) return decision.effectiveModel;
        if (aliasKey !== null && aliasKey !== (state?.aliasKey ?? null)) return aliasKey;
      }
      return fallbackModelForTarget(input.models, state?.lastWorkingModel, state?.trackedModel);
    }
    if (!setting.followNewest || setting.provider !== input.provider) {
      return input.currentModel && input.models.some((m) => m.id === input.currentModel)
        ? input.currentModel
        : null;
    }
    // Always evaluate against the target runner's live list so an offered/refused alias is blocked.
    const resolved = this.resolveForNewSession({
      role: input.role,
      provider: input.provider,
      models: input.models,
      targetKey: input.targetKey,
      projectId: null,
    });
    if (resolved && input.models.some((m) => m.id === resolved)) return resolved;
    return fallbackModelForTarget(input.models, state?.lastWorkingModel, state?.trackedModel);
  }

  /** Evaluate one `(role, provider, targetKey)` and persist state / deduplicated Inbox notice. */
  evaluateRole(
    role: Role,
    provider: string,
    models: readonly ModelInfo[],
    opts: {
      targetKey?: string;
      projectId?: string | null;
      projectDefaultOverrides?: boolean;
      hasConnection?: boolean;
      isFirstEnable?: boolean;
    } = {},
  ): NewestModelDecision {
    const targetKey = opts.targetKey ?? "local";
    if (opts.isFirstEnable) {
      this.lastLists.set(`${targetKey}\n${provider}`, listSignature(models));
    }
    const state = this.store.get(role, provider, targetKey);
    const pending = readPendingModelUpdate(this.deps.inbox, role, provider, targetKey, state);
    const decision = this.evalFor(role, provider, models, { ...opts, targetKey, state, pending });
    this.store.persistDecision(
      role,
      provider,
      targetKey,
      state,
      decision,
      this.nowIso(),
      this.deps.inbox,
    );
    return decision;
  }

  private evalFor(
    role: Role,
    provider: string,
    models: readonly ModelInfo[],
    opts: {
      targetKey: string;
      state: RoleModelStateRow | null;
      pending: ReturnType<typeof readPendingModelUpdate>;
      projectId?: string | null;
      projectDefaultOverrides?: boolean;
      hasConnection?: boolean;
      isFirstEnable?: boolean;
    },
  ): NewestModelDecision {
    const settings = this.deps.settings.get();
    return evaluateNewestModel({
      role,
      provider,
      targetKey: opts.targetKey,
      setting: settings.providers[role],
      models,
      state: opts.state,
      pendingUpdate: opts.pending,
      hasRouting: routeList(settings.routing[role]).length > 0,
      projectDefaultOverrides: opts.projectDefaultOverrides,
      apiKeyBilling: billingFromAuthMethod(this.deps.authMethod?.(provider) ?? null) === "api",
      hasConnection: opts.hasConnection ?? false,
      profileRefusal: (modelId) => this.deps.refusal(provider, modelId),
      budgetHolds: (modelId) =>
        this.deps.budgetHolds?.({
          role,
          provider,
          model: modelId,
          projectId: opts.projectId ?? null,
        }) ?? [],
      isFirstEnable: opts.isFirstEnable,
    });
  }

  /** Handle `POST /api/inbox/:id/newest-model` (`stay` or `switch`). */
  respond(itemId: string, req: NewestModelActionRequest): InboxItem {
    const item = this.deps.inbox.get(itemId);
    const update = item.modelUpdate;
    if (!update) throw badRequest("This inbox item is not a model update", "not_model_update");
    if (item.status !== "open") return item;
    const targetRunner =
      update.targetKey === "local"
        ? this.deps.runner
        : this.deps.runnerForTarget?.(update.targetKey);
    if (req.action === "stay" && !targetRunner) {
      throw conflict(
        "That target machine isn't connected right now, so its model list can't be checked.",
        "target_runner_unavailable",
      );
    }
    const models = targetRunner?.providers().find((p) => p.id === update.provider)?.models ?? [];
    const now = this.nowIso();
    if (req.action === "stay") {
      const stay = canStayOnModel(models, update.fromModel, update.toModel);
      if (!stay.canStay) throw conflict(stay.reason, "cannot_stay_on_model");
      const current = this.deps.settings.get().providers[update.role];
      const nextSettings = this.deps.settings.update({
        providers: {
          [update.role]: {
            ...current,
            provider: update.provider,
            model: update.fromModel,
            followNewest: false,
          },
        },
      });
      this.deps.onSettingsChanged?.(nextSettings);
      const prev = this.store.get(update.role, update.provider, update.targetKey);
      if (prev) {
        this.store.save({
          ...prev,
          trackedModel: update.fromModel,
          trackedCost: findModelInfo(models, update.fromModel)?.cost ?? prev.trackedCost,
          pendingOfferModel: null,
          deferredByBudget: false,
          updatedAt: now,
        });
      }
      return this.deps.inbox.close(item, "resolved", { action: "stay", model: update.fromModel });
    }
    if (update.mode !== "offered") {
      throw badRequest("This model update has nothing to switch to", "not_offered_model_update");
    }
    const prev = this.store.get(update.role, update.provider, update.targetKey);
    this.store.save({
      role: update.role,
      provider: update.provider,
      targetKey: update.targetKey,
      aliasKey: prev?.aliasKey ?? null,
      trackedModel: update.toModel,
      trackedCost: findModelInfo(models, update.toModel)?.cost ?? null,
      lastWorkingModel: prev?.lastWorkingModel ?? null,
      pendingOfferModel: null,
      deferredByBudget: false,
      lastNotifiedKey: prev?.lastNotifiedKey ?? null,
      updatedAt: now,
    });
    return this.deps.inbox.close(item, "resolved", { action: "switch", model: update.toModel });
  }
}
