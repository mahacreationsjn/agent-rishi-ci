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

/** Persisted tracking row for one `(role, provider, targetKey)`. */
export interface RoleModelStateRow {
  role: Role;
  provider: string;
  targetKey: string;
  aliasKey: string | null;
  trackedModel: string | null;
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
  hasRouting: boolean;
  projectDefaultOverrides?: boolean;
  apiKeyBilling: boolean;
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
}

export type NewestModelDecision =
  | {
      action: "noop";
      effectiveModel: string | null;
      clearDeferred?: boolean;
      clearOffer?: boolean;
    }
  | {
      action: "baseline";
      targetId: string;
      aliasKey: string | null;
      effectiveModel: string | null;
    }
  | { action: "defer_budget"; effectiveModel: string | null }
  | ({ action: "apply" } & NewestModelNoticeData)
  | ({ action: "offer" } & NewestModelNoticeData)
  | ({ action: "refuse" } & NewestModelNoticeData);

const ROLE_LABEL: Record<Role, string> = {
  orchestrator: "Orchestrator",
  pm: "Project manager",
  agent: "Agent sessions",
};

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
 * Fallback model when a target's list is unreadable or lacks a new model: prefer the last
 * model that worked on that target (checking the list when readable), else `null`.
 */
export function fallbackModelForTarget(
  models: readonly ModelInfo[],
  lastWorkingModel: string | null | undefined,
  trackedModel: string | null | undefined,
): string | null {
  if (!isReadableModelList(models)) {
    return lastWorkingModel ?? trackedModel ?? null;
  }
  if (lastWorkingModel && models.some((m) => m.id === lastWorkingModel)) return lastWorkingModel;
  if (trackedModel && models.some((m) => m.id === trackedModel)) return trackedModel;
  return null;
}

function moneyReason(
  oldInfo: ModelInfo | undefined,
  newInfo: ModelInfo | undefined,
  opts: { apiKeyBilling: boolean; hasConnection: boolean },
): string {
  if (opts.hasConnection) {
    return "This uses an API-key connection, so a newer model may cost more. Switch only if you want to use it.";
  }
  if (opts.apiKeyBilling) {
    return "This provider is billed by API key, so a newer model may cost more. Switch only if you want to use it.";
  }
  if (oldInfo?.cost === "free" && newInfo?.cost === "paid") {
    return "The newer model is paid while the current one is free, so Agent Rishi did not switch automatically.";
  }
  if (oldInfo?.cost === "free" && newInfo?.cost === undefined) {
    return "The newer model's cost isn't known while the current one is free, so Agent Rishi did not switch automatically.";
  }
  if (oldInfo?.cost === undefined && newInfo?.cost === "paid") {
    return "The newer model is paid while the current model's cost isn't known, so Agent Rishi did not switch automatically.";
  }
  return "Switch only if you want to use the newer model.";
}

export function formatNewestModelMessage(
  mode: "applied" | "offered" | "refused",
  data: Pick<
    NewestModelNoticeData,
    | "role"
    | "provider"
    | "fromModel"
    | "toModel"
    | "reason"
    | "disappeared"
    | "canStay"
    | "cannotStayReason"
  >,
): { title: string; body: string } {
  const roleName = ROLE_LABEL[data.role];
  const from = data.fromModel ?? "its previous model";
  const prefix =
    mode === "applied"
      ? `${roleName}: moved from ${from} to ${data.toModel}`
      : mode === "offered"
        ? `${roleName}: newer model ${data.toModel} available`
        : `${roleName}: stayed on ${from} (${data.toModel} refused)`;
  const parts = [data.reason];
  if (data.disappeared) {
    parts.unshift(`${from} is no longer listed by ${data.provider}.`);
  }
  if (!data.canStay && data.cannotStayReason) {
    parts.push(data.cannotStayReason);
  }
  return { title: prefix, body: parts.join(" ") };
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
  if (!isReadableModelList(models)) {
    return { action: "noop", effectiveModel: fallback };
  }

  const resolved = newestModelEntry(models, aliasKey);
  if (!resolved) {
    return { action: "noop", effectiveModel: fallback };
  }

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
      aliasKey,
      effectiveModel: launchNext ?? fallback,
    };
  }

  const fromModel = state.trackedModel;
  const launchOld = launchableModelId(models, fromModel, resolved.alias) ?? fallback;

  // Same concrete model: restart or sign-out/sign-in with no change -> zero Inbox messages.
  if (resolved.targetId === fromModel) {
    return {
      action: "noop",
      effectiveModel: launchNext ?? launchOld,
      clearDeferred: state.deferredByBudget,
      clearOffer: state.pendingOfferModel !== null,
    };
  }

  const source: "sign-in" | "api" = input.hasConnection || input.apiKeyBilling ? "api" : "sign-in";
  const disappeared = !findModelInfo(models, fromModel);
  const stay = canStayOnModel(models, fromModel, resolved.targetId);
  const cannotStayReason = stay.canStay ? null : stay.reason;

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
    };
  }
  if (newHolds.length > 0) {
    // Shared budget spent for both old and new model alike: silent defer, re-check when freed.
    return { action: "defer_budget", effectiveModel: launchOld };
  }

  // 3. Money / cost check (strictly from billing method, connection flag, and ModelInfo.cost).
  const oldInfo = findModelInfo(models, fromModel);
  const newInfo = findModelInfo(models, resolved.targetId) ?? resolved.info;
  const offerOnly = requiresOfferForCost(oldInfo, newInfo, {
    apiKeyBilling: input.apiKeyBilling,
    hasConnection: input.hasConnection,
  });

  if (offerOnly) {
    return {
      action: "offer",
      role,
      provider,
      targetKey,
      fromModel,
      toModel: resolved.targetId,
      aliasKey,
      reason: moneyReason(oldInfo, newInfo, {
        apiKeyBilling: input.apiKeyBilling,
        hasConnection: input.hasConnection,
      }),
      disappeared,
      canStay: stay.canStay,
      cannotStayReason,
      notifyKey: `offer:${fromModel}->${resolved.targetId}:${disappeared ? "gone" : "new"}`,
      source,
      effectiveModel: launchOld,
    };
  }

  return {
    action: "apply",
    role,
    provider,
    targetKey,
    fromModel,
    toModel: resolved.targetId,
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
