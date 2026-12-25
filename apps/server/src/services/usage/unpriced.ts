import type { BudgetHold, BudgetTarget, ModelPrice, UsageSettings } from "@agent-rishi/contracts";
import type { PricedRow } from "./aggregate";
import { periodStart } from "./alerts";
import { type BudgetClock, budgetMatches, isAllowed } from "./budgets";
import { findPrice } from "./prices";

/** OpenCode's names for model servers on this computer: `ollama/qwen3`. */
const LOCAL_MODEL = /^(ollama|lmstudio|llama\.cpp|llamacpp|local)\//i;

/** Whether a ledger row's model runs on this computer or network, where a token costs nothing. */
export function ranLocally(
  row: Pick<PricedRow, "provider" | "model" | "connectionId">,
  isLocal: (connectionId: string) => boolean = () => false,
): boolean {
  if (row.provider === "fake") return true;
  if (row.connectionId) return isLocal(row.connectionId);
  return row.provider === "opencode" && LOCAL_MODEL.test(row.model);
}

/**
 * Whether the spend of a model without a price can be left alone: it runs on this computer or
 * network, or it is OpenCode's own sign-in, which reports what a turn cost (unless this month has
 * a turn of the model without a cost).
 */
function needsNoPrice(
  target: BudgetTarget,
  rows: () => Iterable<PricedRow>,
  isLocal: (connectionId: string) => boolean,
): boolean {
  if (target.provider === "fake") return true;
  const [kind, id = ""] = target.connection?.split(":") ?? [];
  if (kind === "connection") return isLocal(id);
  if (target.provider !== "opencode") return false;
  if (LOCAL_MODEL.test(target.model ?? "")) return true;
  for (const row of rows()) {
    const same = row.provider === target.provider && row.model === target.model;
    if (same && row.costSource === "unpriced") return false;
  }
  return true;
}

/** The model of `target` when nothing says what it costs, and it does cost something. */
export function hasNoPrice(
  target: BudgetTarget,
  prices: readonly ModelPrice[],
  today: string,
  isLocal: (connectionId: string) => boolean,
): string | null {
  if (!unpricedModelHold(target, prices, today)) return null;
  return needsNoPrice(target, () => [], isLocal) ? null : (target.model ?? null);
}

/** What a session without a model of its own is called in the ledger. */
const DEFAULT_MODEL = "default";

/**
 * A session that names no model runs on its CLI's default one. The target with that model, when the
 * CLI says which it is; null when nothing speaks against it: nobody knows its price, but no turn of
 * it went uncounted yet (Claude Code and others report what a turn cost themselves).
 */
function withDefaultModel(
  target: BudgetTarget,
  settings: UsageSettings,
  rows: () => Iterable<PricedRow>,
  defaultModel: (provider: string) => string | undefined,
): BudgetTarget | null {
  const { provider } = target;
  if (!provider || provider === "fake" || target.model) return target;
  const model = defaultModel(provider);
  if (model && findPrice(provider, model, settings.prices)) return null;
  const uncounted =
    settings.failClosedUnpriced ||
    [...rows()].some(
      (r) =>
        r.provider === provider &&
        r.costSource === "unpriced" &&
        (r.model === DEFAULT_MODEL || r.model === model),
    );
  return uncounted ? { ...target, model: model ?? DEFAULT_MODEL } : null;
}

/**
 * The hold for a cloud model without a price (§8): a budget that stops work would count its spend
 * as nothing and never stop it. With `failClosedUnpriced` it holds every such model; without, only
 * one that a budget with Stop counts now. `rows` is the month's priced usage.
 */
export function unpricedHold(
  settings: UsageSettings,
  target: BudgetTarget,
  clock: BudgetClock,
  rows: () => Iterable<PricedRow>,
  isLocal: (connectionId: string) => boolean = () => false,
  defaultModel: (provider: string) => string | undefined = () => undefined,
): BudgetHold | null {
  const named = withDefaultModel(target, settings, rows, defaultModel);
  if (named !== target)
    return named && unpricedHold(settings, named, clock, rows, isLocal, defaultModel);
  const hold = unpricedModelHold(target, settings.prices, clock.today);
  if (!hold || settings.failClosedUnpriced) return hold;
  const budget = settings.budgets.find((b) => {
    if (!b.enabled || !b.stop || !budgetMatches(b, target)) return false;
    const start = periodStart(b.period, clock.today);
    const sessionId = b.perRun ? target.sessionId : null;
    return !isAllowed(clock.allowances, b.id, start, clock.timezone, sessionId);
  });
  if (!budget || needsNoPrice(target, rows, isLocal)) return null;
  return {
    ...hold,
    limitUsd: budget.limitUsd,
    reason: `${target.model} has no price, so the budget that stops work can't count it. Add its price under Usage › Prices, or choose another model`,
  };
}

/**
 * Fail-closed hold when `failClosedUnpriced` is enabled and the target specifies a concrete model
 * with neither a `ModelPrice` override nor a bundled table entry.
 */
export function unpricedModelHold(
  target: BudgetTarget,
  prices: readonly ModelPrice[],
  today: string,
): BudgetHold | null {
  if (!target.provider || !target.model) return null;
  if (findPrice(target.provider, target.model, [...prices])) return null;
  return {
    budgetId: `unpriced:${target.provider}:${target.model}`,
    periodStart: today,
    sessionId: target.sessionId,
    spentUsd: 0,
    limitUsd: 0,
    reason: `Unpriced model ${target.provider}/${target.model}: configure a ModelPrice override before paid dispatch`,
  };
}
