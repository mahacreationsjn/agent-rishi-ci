import {
  type BillingMode,
  type FactoryItem,
  type FactoryTuning,
  findModelInfo,
  type ModelInfo,
  type Project,
  type RoleDefaults,
} from "@agent-rishi/contracts";
import { PROVIDER_FAILURE_BACKOFF_MS } from "./availability";
import { type FactoryContext, raiseInbox } from "./context";

/** Maximum provider switches allowed per work item (shared across builder and reviewer). */
export const MAX_LIMIT_SWITCHES = 2;
/** ISO-timestamp nudge prefix counting completed provider switches on an item. */
export const SWITCH_PREFIX = "limit_switch_";
/** ISO-timestamp nudge prefix skipping a provider switched away from until its limit resets. */
export const SWITCH_SKIP_PREFIX = "limit_switch_skip_";

/** Eligible switch destination with optional exact free-model pinning. */
export interface SwitchTarget {
  provider: string;
  /** Exact model id to start on when pinned (required for free-model targets); null uses provider default. */
  model: string | null;
  /** True when the switch was authorized by `model` being reported as `cost: "free"`. */
  free: boolean;
}

/** How many completed usage-limit switches this item has made so far. */
export function switchCount(item: Pick<FactoryItem, "nudges">): number {
  let n = 0;
  while (item.nudges[`${SWITCH_PREFIX}${n + 1}`]) n++;
  return n;
}

/** Providers this item switched away from whose recorded limit skip has not expired yet. */
export function skippedBySwitch(item: Pick<FactoryItem, "nudges">, now: Date): string[] {
  const nowMs = now.getTime();
  return Object.entries(item.nudges).flatMap(([key, until]) =>
    key.startsWith(SWITCH_SKIP_PREFIX) && Date.parse(until) > nowMs
      ? [key.slice(SWITCH_SKIP_PREFIX.length)]
      : [],
  );
}

/** Whether to wait (setting off or reset within wait threshold) or switch now. */
export function shouldWaitForReset(
  tuning: Pick<FactoryTuning, "switchProviderOnLimit" | "switchProviderWaitMin">,
  until: string | null,
  nowMs: number,
): "off" | "near" | "switch" {
  if (!tuning.switchProviderOnLimit) return "off";
  if (until !== null) {
    const resetMs = Date.parse(until);
    if (Number.isFinite(resetMs) && resetMs - nowMs <= tuning.switchProviderWaitMin * 60_000) {
      return "near";
    }
  }
  return "switch";
}

/**
 * Never switch to a provider that bills per token when the current provider does not.
 * A provider with unknown billing is allowed from a subscription only when the exact model
 * it would run is reported as `cost: "free"`. `api` billing stays refused even for free models.
 */
export function billingAllowed(
  fromBilling: BillingMode | undefined,
  candidateBilling: BillingMode | undefined,
  candidateCost?: ModelInfo["cost"],
): boolean {
  if (fromBilling === "subscription") {
    return (
      candidateBilling === "subscription" ||
      (candidateBilling !== "api" && candidateCost === "free")
    );
  }
  if (fromBilling === "api") return true;
  // Unknown current billing: never move to an API-billed provider.
  return candidateBilling !== "api";
}

/**
 * Resolve the single model a candidate provider would run: the agent role's own model when the
 * role is on that provider, else that provider's concrete `isDefault` model (using `resolvedId`
 * when `id === "default"`). Never scans for another free model.
 */
export function resolveSwitchTargetModel(
  models: readonly ModelInfo[],
  roleAgent: Pick<RoleDefaults, "provider" | "model">,
  providerId: string,
): { model: string | null; cost: ModelInfo["cost"] } {
  const roleModel = roleAgent.provider === providerId ? roleAgent.model?.trim() : null;
  if (roleModel && roleModel !== "default") {
    const entry = findModelInfo(models, roleModel);
    return { model: roleModel, cost: entry?.cost };
  }
  const entry = models.find((m) => m.isDefault === true);
  if (!entry) return { model: null, cost: undefined };
  const concrete = entry.id !== "default" ? entry.id : (entry.resolvedId ?? null);
  if (!concrete) return { model: null, cost: undefined };
  return { model: concrete, cost: entry.cost };
}

/** Plausible skip expiry for a provider that hit its usage limit. */
export function switchSkipUntil(until: string | null, now: Date): string {
  const nowMs = now.getTime();
  if (until) {
    const parsed = Date.parse(until);
    if (Number.isFinite(parsed) && parsed > nowMs) return new Date(parsed).toISOString();
  }
  return new Date(nowMs + PROVIDER_FAILURE_BACKOFF_MS).toISOString();
}

/** Record ISO switch timestamps into `nudges` (never non-ISO strings). */
export function withSwitchMarks(
  nudges: FactoryItem["nudges"],
  switchNumber: number,
  fromProvider: string,
  skipUntil: string,
  at: string,
): FactoryItem["nudges"] {
  return {
    ...nudges,
    [`${SWITCH_PREFIX}${switchNumber}`]: at,
    [`${SWITCH_SKIP_PREFIX}${fromProvider}`]: skipUntil,
  };
}

/** Deterministic Inbox id for a switch notice (one per item and switch number). */
export function switchInboxId(itemId: string, switchNumber: number): string {
  return `inbox:factory-switch:${itemId}:${switchNumber}`;
}

/** Label naming a free model target when present (e.g. `" (gw/free-model, free)"`). */
function freeModelTag(target?: Pick<SwitchTarget, "model" | "free">): string {
  return target?.free && target.model ? ` (${target.model}, free)` : "";
}

/** One-line switch note shown on the item and Factory view. */
export function switchNote(
  role: "builder" | "reviewer",
  fromName: string,
  toName: string,
  reason: string,
  target?: Pick<SwitchTarget, "model" | "free">,
): string {
  return `Switched ${role} from ${fromName} to ${toName}${freeModelTag(target)}: ${reason}`;
}

/** Raise the switch notice once per item and switch number (never recreates if dismissed). */
export function raiseSwitchInbox(
  ctx: FactoryContext,
  item: FactoryItem,
  role: "builder" | "reviewer",
  fromProvider: string,
  toProvider: string,
  switchNumber: number,
  reason: string,
  target?: Pick<SwitchTarget, "model" | "free">,
): void {
  const id = switchInboxId(item.id, switchNumber);
  if (ctx.inbox.find(id)) return;
  const fromName = ctx.sessions.displayName(fromProvider);
  const toName = ctx.sessions.displayName(toProvider);
  const modelInBody = target?.free && target.model ? ` on ${target.model} (free)` : "";
  raiseInbox(ctx, {
    id,
    kind: "automation_result",
    notify: "factory",
    priority: "low",
    projectId: item.projectId,
    sessionId: role === "builder" ? item.builderSessionId : item.reviewerSessionId,
    issue: item.issue,
    pr: item.pr,
    title: `Switched ${role} from ${fromName} to ${toName}${freeModelTag(target)}: ${item.title}`,
    body: `The ${role} moved from ${fromName} to ${toName}${modelInBody} because ${reason}.`,
  });
}

/**
 * Re-check a chosen switch target right before starting the replacement session so a model that
 * disappeared, turned paid, flipped to `api` billing, or became blocked never starts silently.
 */
export async function verifySwitchTarget(
  ctx: FactoryContext,
  project: Project,
  fromProvider: string,
  target: SwitchTarget,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const toName = ctx.sessions.displayName(target.provider);
  if (!ctx.sessions.providers().includes(target.provider)) {
    return { ok: false, reason: `${toName} is no longer available` };
  }
  const billing: Record<string, BillingMode> =
    (await ctx.usage.providerBilling?.().catch(() => ({}))) ?? {};
  const candidateBilling = billing[target.provider];
  if (target.free) {
    if (candidateBilling === "api") {
      return { ok: false, reason: `${toName} bills by token` };
    }
    if (!target.model) {
      return { ok: false, reason: `no free model is pinned for ${toName}` };
    }
    const entry = findModelInfo(ctx.sessions.models(target.provider), target.model);
    if (!entry) {
      return { ok: false, reason: `model ${target.model} is no longer listed on ${toName}` };
    }
    if (entry.cost !== "free") {
      return { ok: false, reason: `model ${target.model} is no longer free on ${toName}` };
    }
  } else if (!billingAllowed(billing[fromProvider], candidateBilling)) {
    return { ok: false, reason: `${toName} bills by token` };
  }
  const followups = ctx.sessions.sessionService.followups;
  if (!(followups?.modelAllowed(target.provider, target.model) ?? true)) {
    return {
      ok: false,
      reason: `model ${target.model ?? toName} is not allowed by the model profile`,
    };
  }
  if (followups?.budgetBlocked(project.id, target.provider, target.model) ?? false) {
    return {
      ok: false,
      reason: `model ${target.model ?? toName} is blocked by budgets`,
    };
  }
  return { ok: true };
}

/**
 * Filter candidate switch targets using the same rules as new work plus billing safety,
 * free-model pinning for unknown-billing providers, and the per-item switch cap.
 */
export async function eligibleSwitchTargets(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
  fromProvider: string,
  opts: { wantedAuto?: boolean; excludeProviders?: readonly string[]; ignoreCap?: boolean } = {},
): Promise<{ eligible: SwitchTarget[]; reason: string | null }> {
  if (!opts.ignoreCap && switchCount(item) >= MAX_LIMIT_SWITCHES) {
    return { eligible: [], reason: `already switched ${MAX_LIMIT_SWITCHES} times` };
  }
  if (opts.wantedAuto) {
    const route = ctx.sessions.agentRoute?.(project);
    if (route !== undefined && route !== null) {
      return { eligible: [], reason: `no routing choice available (${route})` };
    }
  }
  const skipped = new Set([
    fromProvider,
    ...skippedBySwitch(item, ctx.now()),
    ...(opts.excludeProviders ?? []),
  ]);
  const available = ctx.sessions.providers().filter((p) => !skipped.has(p));
  if (available.length === 0) {
    return { eligible: [], reason: "no other eligible provider is available" };
  }
  const billing: Record<string, BillingMode> =
    (await ctx.usage.providerBilling?.().catch(() => ({}))) ?? {};
  const roleAgent = ctx.settings.get().providers.agent;
  const followups = ctx.sessions.sessionService.followups;
  const resolved = available.map((provider) => {
    const candidateBilling = billing[provider];
    const checkFree = candidateBilling !== "subscription" && candidateBilling !== "api";
    const modelInfo = checkFree
      ? resolveSwitchTargetModel(ctx.sessions.models(provider), roleAgent, provider)
      : { model: null, cost: undefined };
    const isFree = checkFree && modelInfo.cost === "free" && modelInfo.model !== null;
    const target: SwitchTarget = {
      provider,
      model: isFree ? modelInfo.model : null,
      free: isFree,
    };
    return { provider, candidateBilling, cost: modelInfo.cost, target };
  });
  const allowed = resolved.filter(
    ({ provider, target }) =>
      (followups?.modelAllowed(provider, target.model) ?? true) &&
      !(followups?.budgetBlocked(project.id, provider, target.model) ?? false),
  );
  if (allowed.length === 0) {
    return {
      eligible: [],
      reason: "no other provider is allowed by the model profile and budgets",
    };
  }
  const safe = allowed.filter(({ candidateBilling, cost }) =>
    billingAllowed(billing[fromProvider], candidateBilling, cost),
  );
  if (safe.length === 0) {
    const hasNonApiUnknown = allowed.some(({ candidateBilling }) => candidateBilling !== "api");
    return {
      eligible: [],
      reason: hasNonApiUnknown
        ? "the only other available providers bill by token or do not use a free model"
        : "the only other available providers bill by token",
    };
  }
  const preferredIds = [project.defaultProvider, roleAgent.provider].filter(
    (p): p is string => typeof p === "string" && p !== "auto",
  );
  const byId = new Map(safe.map((entry) => [entry.provider, entry.target]));
  const preferred = [...new Set(preferredIds)].flatMap((id) => {
    const target = byId.get(id);
    return target ? [target] : [];
  });
  const preferredSet = new Set(preferred.map((t) => t.provider));
  const rest = safe.map((e) => e.target).filter((t) => !preferredSet.has(t.provider));
  return { eligible: [...preferred, ...rest], reason: null };
}

/** Filter candidate provider ids (convenience wrapper over `eligibleSwitchTargets`). */
export async function eligibleSwitchProviders(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
  fromProvider: string,
  opts: { wantedAuto?: boolean; excludeProviders?: readonly string[] } = {},
): Promise<{ eligible: string[]; reason: string | null }> {
  const { eligible, reason } = await eligibleSwitchTargets(ctx, project, item, fromProvider, opts);
  return { eligible: eligible.map((t) => t.provider), reason };
}
