import {
  type BudgetHold,
  canStayOnModel,
  findModelInfo,
  isReadableModelList,
  type ModelInfo,
  newestModelEntry,
  type Role,
  type RoleDefaults,
  requiresOfferForCost,
} from "@agent-rishi/contracts";
import { type PendingModelUpdate, pendingDecisionWhileUnreadable } from "./newest-model-pending";

/** Persisted tracking row for one `(role, provider, targetKey)`. */
export interface RoleModelStateRow {
  role: Role;
  provider: string;
  targetKey: string;
  aliasKey: string | null;
  trackedModel: string | null;
  trackedCost: "free" | "paid" | null;
  lastWorkingModel: string | null;
  pendingOfferModel: string | null;
  deferredByBudget: boolean;
  lastNotifiedKey: string | null;
  updatedAt: string;
}

export interface NewestModelEvalInput {
  role: Role;
  provider: string;
  targetKey: string;
  setting: RoleDefaults;
  models: readonly ModelInfo[];
  state: RoleModelStateRow | null;
  /** Open offer/refusal Inbox metadata for this `(role, provider, targetKey)`, when available. */
  pendingUpdate?: PendingModelUpdate | null;
  hasRouting: boolean;
  projectDefaultOverrides?: boolean;
  apiKeyBilling: boolean;
  /** False while the first setup check since start hasn't finished yet (billing unknown). */
  billingChecked?: boolean;
  hasConnection: boolean;
  profileRefusal: (modelId: string) => string | null;
  budgetHolds: (modelId: string | null) => readonly BudgetHold[];
  isFirstEnable?: boolean;
}

export interface NewestModelNoticeData {
  role: Role;
  provider: string;
  targetKey: string;
  fromModel: string | null;
  toModel: string;
  aliasKey: string | null;
  reason: string;
  disappeared: boolean;
  canStay: boolean;
  cannotStayReason: string | null;
  notifyKey: string;
  source: "sign-in" | "api";
  /** The model id to pass to a new session on this runner/target, if any. */
  effectiveModel: string | null;
  /** Set when staying on the old model isn't possible (alias-only), so new sessions must wait. */
  blockedReason?: string;
}

export type NewestModelDecision =
  | {
      action: "noop";
      effectiveModel: string | null;
      clearDeferred?: boolean;
      clearOffer?: boolean;
      clearNotified?: boolean;
      updatedCost?: "free" | "paid" | null;
      /** Set when a pending offer/refusal or unchecked billing blocks new sessions. */
      blockedReason?: string;
      /** True when a move was held only because provider billing hasn't been checked yet. */
      waitingForBilling?: boolean;
    }
  | {
      action: "baseline";
      targetId: string;
      targetCost: "free" | "paid" | null;
      aliasKey: string | null;
      effectiveModel: string | null;
    }
  | {
      action: "defer_budget";
      effectiveModel: string | null;
      blockedReason?: string;
    }
  | ({ action: "apply"; targetCost: "free" | "paid" | null } & NewestModelNoticeData)
  | ({ action: "offer" } & NewestModelNoticeData)
  | ({ action: "refuse" } & NewestModelNoticeData);

/**
 * The model id that can safely be passed to a CLI whose model list is `models`: the concrete
 * target id when listed as its own `id`, else its listed alias, else `null` (never start a
 * session on a model its CLI doesn't list).
 */
export function launchableModelId(
  models: readonly ModelInfo[],
  targetId: string | null | undefined,
  alias?: string | null,
): string | null {
  if (targetId && models.some((m) => m.id === targetId)) return targetId;
  if (alias && models.some((m) => m.id === alias)) return alias;
  return null;
}

/**
 * A selectable model id that keeps a session on the **old** model (`fromModel`). Never returns
 * an alias whose `resolvedId` now points to another model (such as the offered or refused one).
 */
function safeOldModel(
  models: readonly ModelInfo[],
  fromModel: string,
  lastWorkingModel: string | null | undefined,
): string | null {
  if (models.some((m) => m.id === fromModel)) return fromModel;
  if (
    lastWorkingModel &&
    models.some(
      (m) =>
        m.id === lastWorkingModel &&
        (!m.resolvedId || m.resolvedId === m.id || m.resolvedId === fromModel),
    )
  ) {
    return lastWorkingModel;
  }
  return null;
}

/**
 * Fallback model when a target's list is unreadable or lacks a new model: prefer the last
 * model that worked on that target (checking the list when readable, and never returning an
 * alias that now resolves to a different model), else `null`.
 */
export function fallbackModelForTarget(
  models: readonly ModelInfo[],
  lastWorkingModel: string | null | undefined,
  trackedModel: string | null | undefined,
): string | null {
  if (!isReadableModelList(models)) {
    return lastWorkingModel ?? trackedModel ?? null;
  }
  const safeEntry = (id: string | null | undefined) =>
    Boolean(
      id &&
        models.some(
          (m) =>
            m.id === id &&
            (!m.resolvedId || m.resolvedId === m.id || m.resolvedId === trackedModel),
        ),
    );
  if (safeEntry(lastWorkingModel)) return lastWorkingModel ?? null;
  if (safeEntry(trackedModel)) return trackedModel ?? null;
  return null;
}

function moneyReason(
  oldCost: "free" | "paid" | undefined,
  newCost: "free" | "paid" | undefined,
  opts: { apiKeyBilling: boolean; hasConnection: boolean },
): string {
  if (opts.hasConnection) {
    return "This uses an API-key connection, so a newer model may cost more. Switch only if you want to use it.";
  }
  if (opts.apiKeyBilling) {
    return "This provider is billed by API key, so a newer model may cost more. Switch only if you want to use it.";
  }
  if (oldCost === "free" && newCost === "paid") {
    return "The newer model is paid while the current one is free, so Agent Rishi did not switch automatically.";
  }
  if (oldCost === "free" && newCost === undefined) {
    return "The newer model's cost isn't known while the current one is free, so Agent Rishi did not switch automatically.";
  }
  if (oldCost === undefined && newCost === "paid") {
    return "The newer model is paid while the current model's cost isn't known, so Agent Rishi did not switch automatically.";
  }
  return "Switch only if you want to use the newer model.";
}

/** Pure decision function for evaluating a role on **Newest** against one runner's model list. */
export function evaluateNewestModel(input: NewestModelEvalInput): NewestModelDecision {
  const { role, provider, targetKey, setting, models, state } = input;
  const fallback = fallbackModelForTarget(models, state?.lastWorkingModel, state?.trackedModel);
  if (!setting.followNewest || setting.provider === "auto" || setting.provider !== provider) {
    return { action: "noop", effectiveModel: null };
  }
  if (input.hasRouting || input.projectDefaultOverrides) {
    return { action: "noop", effectiveModel: null };
  }
  const aliasKey = setting.model && setting.model !== "default" ? setting.model : null;

  // Unreadable list (empty or bare `default` placeholder): preserve baseline, zero messages.
  // An explicitly picked concrete model is still honoured over any old tracked model.
  if (!isReadableModelList(models)) {
    const offerWhy = moneyReason(state?.trackedCost ?? undefined, undefined, {
      apiKeyBilling: input.apiKeyBilling,
      hasConnection: input.hasConnection,
    });
    const pending = pendingDecisionWhileUnreadable(state, aliasKey, input.pendingUpdate, offerWhy);
    if (pending) return pending;
    return { action: "noop", effectiveModel: aliasKey ?? fallback };
  }

  const resolved = newestModelEntry(models, aliasKey);
  if (!resolved) {
    return { action: "noop", effectiveModel: aliasKey ?? fallback };
  }

  const newInfo = findModelInfo(models, resolved.targetId) ?? resolved.info;
  const newCost = newInfo.cost ?? null;
  const launchNext = launchableModelId(models, resolved.targetId, resolved.alias);

  // First-time enable, missing baseline, or alias change: record silently with no Inbox message.
  if (
    input.isFirstEnable ||
    !state ||
    !state.trackedModel ||
    (state.aliasKey ?? null) !== aliasKey
  ) {
    return {
      action: "baseline",
      targetId: resolved.targetId,
      targetCost: newCost,
      aliasKey,
      effectiveModel: launchNext ?? fallback,
    };
  }

  const fromModel = state.trackedModel;

  // Same concrete model: restart or sign-out/sign-in with no change -> zero Inbox messages.
  if (resolved.targetId === fromModel) {
    const launchSame =
      launchableModelId(models, fromModel, resolved.alias) ??
      safeOldModel(models, fromModel, state.lastWorkingModel);
    return {
      action: "noop",
      effectiveModel: launchSame,
      clearDeferred: state.deferredByBudget,
      clearOffer: state.pendingOfferModel !== null,
      clearNotified:
        state.lastNotifiedKey?.startsWith("refuse:") === true ||
        state.lastNotifiedKey?.startsWith("offer:") === true,
      ...(state.trackedCost !== newCost ? { updatedCost: newCost } : {}),
    };
  }

  const source: "sign-in" | "api" = input.hasConnection || input.apiKeyBilling ? "api" : "sign-in";
  const disappeared = !findModelInfo(models, fromModel);
  const stay = canStayOnModel(models, fromModel, resolved.targetId);
  const cannotStayReason = stay.canStay ? null : stay.reason;
  // Never fall back to an alias that now resolves to the new model.
  const launchOld = safeOldModel(models, fromModel, state.lastWorkingModel);

  // While billing hasn't been checked yet since start, hold any move to a newer model without
  // applying, offering, refusing, or saving anything.
  if (input.billingChecked === false && !input.hasConnection) {
    const why = `Waiting to check how ${provider} is billed before moving from ${fromModel} to ${resolved.targetId}.`;
    return {
      action: "noop",
      effectiveModel: launchOld,
      waitingForBilling: true,
      ...(launchOld === null
        ? { blockedReason: `${why} ${stay.canStay ? "" : stay.reason}`.trim() }
        : {}),
    };
  }

  // 1. Model profile check (about the new model).
  const profileWhy = input.profileRefusal(resolved.targetId);
  if (profileWhy) {
    return {
      action: "refuse",
      role,
      provider,
      targetKey,
      fromModel,
      toModel: resolved.targetId,
      aliasKey,
      reason: profileWhy,
      disappeared,
      canStay: stay.canStay,
      cannotStayReason,
      notifyKey: `refuse:profile:${fromModel}->${resolved.targetId}:${profileWhy}`,
      source,
      effectiveModel: launchOld,
      ...(launchOld === null
        ? { blockedReason: `${profileWhy} ${stay.canStay ? "" : stay.reason}`.trim() }
        : {}),
    };
  }

  // 2. Budget check: distinguish model-specific holds from shared holds.
  const newHolds = input.budgetHolds(resolved.targetId);
  const oldHolds = input.budgetHolds(fromModel);
  const oldBudgetIds = new Set(oldHolds.map((h) => h.budgetId));
  const newOnlyHolds = newHolds.filter((h) => !oldBudgetIds.has(h.budgetId));
  if (newOnlyHolds.length > 0) {
    const first = newOnlyHolds[0];
    const why = first?.reason ?? "Stopped by a budget for the newer model.";
    return {
      action: "refuse",
      role,
      provider,
      targetKey,
      fromModel,
      toModel: resolved.targetId,
      aliasKey,
      reason: why,
      disappeared,
      canStay: stay.canStay,
      cannotStayReason,
      notifyKey: `refuse:budget:${fromModel}->${resolved.targetId}:${first?.budgetId ?? "unknown"}`,
      source,
      effectiveModel: launchOld,
      ...(launchOld === null
        ? { blockedReason: `${why} ${stay.canStay ? "" : stay.reason}`.trim() }
        : {}),
    };
  }
  if (newHolds.length > 0) {
    // Shared budget spent for both old and new model alike: silent defer, re-check when freed.
    return {
      action: "defer_budget",
      effectiveModel: launchOld,
      ...(launchOld === null
        ? {
            blockedReason: `Waiting for the shared budget to free up because ${fromModel} is no longer listed separately from ${resolved.targetId}.`,
          }
        : {}),
    };
  }

  // 3. Money / cost check: fall back to persisted trackedCost when the old model left the list.
  const oldInfo = findModelInfo(models, fromModel);
  const oldCostInfo = oldInfo ?? (state.trackedCost ? { cost: state.trackedCost } : undefined);
  const offerOnly = requiresOfferForCost(oldCostInfo, newInfo, {
    apiKeyBilling: input.apiKeyBilling,
    hasConnection: input.hasConnection,
  });

  if (offerOnly) {
    const why = moneyReason(oldCostInfo?.cost, newInfo.cost, {
      apiKeyBilling: input.apiKeyBilling,
      hasConnection: input.hasConnection,
    });
    return {
      action: "offer",
      role,
      provider,
      targetKey,
      fromModel,
      toModel: resolved.targetId,
      aliasKey,
      reason: why,
      disappeared,
      canStay: stay.canStay,
      cannotStayReason,
      notifyKey: `offer:${fromModel}->${resolved.targetId}:${disappeared ? "gone" : "new"}`,
      source,
      effectiveModel: launchOld,
      ...(launchOld === null
        ? { blockedReason: `${why} ${stay.canStay ? "" : stay.reason}`.trim() }
        : {}),
    };
  }

  return {
    action: "apply",
    role,
    provider,
    targetKey,
    fromModel,
    toModel: resolved.targetId,
    targetCost: newCost,
    aliasKey,
    reason: resolved.alias
      ? `Updated automatically because ${provider} moved the ${resolved.alias} alias to ${resolved.targetId} for new sessions. Running sessions keep their model.`
      : `Updated automatically because ${provider} moved its default model to ${resolved.targetId} for new sessions. Running sessions keep their model.`,
    disappeared,
    canStay: stay.canStay,
    cannotStayReason,
    notifyKey: `apply:${fromModel}->${resolved.targetId}:${disappeared ? "gone" : "new"}`,
    source,
    effectiveModel: launchNext ?? fallback,
  };
}
