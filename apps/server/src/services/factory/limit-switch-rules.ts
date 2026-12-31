import type {
  BillingMode,
  FactoryItem,
  FactoryTuning,
  Project,
} from "@agent-rishi/contracts";
import { PROVIDER_FAILURE_BACKOFF_MS } from "./availability";
import { type FactoryContext, raiseInbox } from "./context";

/** Maximum provider switches allowed per work item (shared across builder and reviewer). */
export const MAX_LIMIT_SWITCHES = 2;
/** ISO-timestamp nudge prefix counting completed provider switches on an item. */
export const SWITCH_PREFIX = "limit_switch_";
/** ISO-timestamp nudge prefix skipping a provider switched away from until its limit resets. */
export const SWITCH_SKIP_PREFIX = "limit_switch_skip_";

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

/** Never switch to a provider that bills per token when the current provider does not. */
export function billingAllowed(
  fromBilling: BillingMode | undefined,
  candidateBilling: BillingMode | undefined,
): boolean {
  if (fromBilling === "subscription") return candidateBilling === "subscription";
  if (fromBilling === "api") return true;
  // Unknown current billing: never move to an API-billed provider.
  return candidateBilling !== "api";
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

/** One-line switch note shown on the item and Factory view. */
export function switchNote(
  role: "builder" | "reviewer",
  fromName: string,
  toName: string,
  reason: string,
): string {
  return `Switched ${role} from ${fromName} to ${toName}: ${reason}`;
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
): void {
  const id = switchInboxId(item.id, switchNumber);
  if (ctx.inbox.find(id)) return;
  const fromName = ctx.sessions.displayName(fromProvider);
  const toName = ctx.sessions.displayName(toProvider);
  raiseInbox(ctx, {
    id,
    kind: "automation_result",
    notify: "factory",
    priority: "low",
    projectId: item.projectId,
    sessionId: role === "builder" ? item.builderSessionId : item.reviewerSessionId,
    issue: item.issue,
    pr: item.pr,
    title: `Switched ${role} from ${fromName} to ${toName}: ${item.title}`,
    body: `The ${role} moved from ${fromName} to ${toName} because ${reason}.`,
  });
}

/** Filter candidate providers using the same rules as new work plus billing safety and cap. */
export async function eligibleSwitchProviders(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
  fromProvider: string,
  opts: { wantedAuto?: boolean; excludeProviders?: readonly string[] } = {},
): Promise<{ eligible: string[]; reason: string | null }> {
  if (switchCount(item) >= MAX_LIMIT_SWITCHES) {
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
  const followups = ctx.sessions.sessionService.followups;
  const allowed = available.filter(
    (p) =>
      (followups?.modelAllowed(p, null) ?? true) &&
      !(followups?.budgetBlocked(project.id, p, null) ?? false),
  );
  if (allowed.length === 0) {
    return {
      eligible: [],
      reason: "no other provider is allowed by the model profile and budgets",
    };
  }
  const billing: Record<string, BillingMode> =
    (await ctx.usage.providerBilling?.().catch(() => ({}))) ?? {};
  const safe = allowed.filter((p) => billingAllowed(billing[fromProvider], billing[p]));
  if (safe.length === 0) {
    return {
      eligible: [],
      reason: "the only other available providers bill by token",
    };
  }
  const roleDefault = ctx.settings.get().providers.agent.provider;
  const preferred = [project.defaultProvider, roleDefault].filter(
    (p): p is string => typeof p === "string" && p !== "auto" && safe.includes(p),
  );
  const rest = safe.filter((p) => !preferred.includes(p));
  return { eligible: [...new Set([...preferred, ...rest])], reason: null };
}
