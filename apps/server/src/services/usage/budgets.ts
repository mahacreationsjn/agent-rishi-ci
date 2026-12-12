import {
  type BudgetAllowance,
  type BudgetHeldCounts,
  type BudgetHold,
  type BudgetRunStatus,
  type BudgetStatus,
  type BudgetTarget,
  type ModelPrice,
  type Role,
  type UsageBudget,
  ZERO_BUDGET_HELD,
} from "@agent-rishi/contracts";
import { type PricedRow, sourceKey } from "./aggregate";
import { atLimit, budgetStatus, periodStart } from "./alerts";
import { findPrice } from "./prices";

/**
 * Budgets that stop work (§8, F10b): which work a budget counts, what it has spent in its
 * period, and whether it stops a target's new work. Pure, over priced ledger rows.
 */

/** What a budget is matched against: a ledger row's or a target's project, role and connection. */
export interface BudgetSubject {
  projectId: string | null;
  role: Role;
  /** `connection:<id>`, `sign-in:<cli>`, or `unknown` (a turn whose connection was lost). */
  connection: string;
  team?: { teamId: string; runId: string; roleId: string };
}

/**
 * True when a budget counts this work. Null is "any": a project budget never counts projectless
 * work, an all-projects one does. Usage recorded as `unknown` counts only for a budget of every
 * connection.
 */
export function budgetMatches(budget: UsageBudget, subject: BudgetSubject): boolean {
  if (budget.projectId !== null && subject.projectId !== budget.projectId) return false;
  if (budget.role !== null && subject.role !== budget.role) return false;
  if (budget.connection !== null && subject.connection !== budget.connection) return false;
  if (budget.teamId && subject.team?.teamId !== budget.teamId) return false;
  if (budget.teamRunId && subject.team?.runId !== budget.teamRunId) return false;
  if (budget.teamRoleId && subject.team?.roleId !== budget.teamRoleId) return false;
  return true;
}

/** A ledger row as a budget sees it. */
export function rowSubject(row: PricedRow): BudgetSubject {
  const team =
    row.teamId && row.teamRunId && row.teamRoleId
      ? { teamId: row.teamId, runId: row.teamRunId, roleId: row.teamRoleId }
      : undefined;
  return { projectId: row.projectId, role: row.role, connection: sourceKey(row), team };
}

/**
 * True when an edit changes what a budget counts or when: its allowances and stop episodes no
 * longer apply.
 */
export function budgetScopeChanged(before: UsageBudget, after: UsageBudget): boolean {
  return (
    before.projectId !== after.projectId ||
    before.role !== after.role ||
    before.connection !== after.connection ||
    (before.teamId ?? null) !== (after.teamId ?? null) ||
    (before.teamRunId ?? null) !== (after.teamRunId ?? null) ||
    (before.teamRoleId ?? null) !== (after.teamRoleId ?? null) ||
    before.perRun !== after.perRun ||
    before.period !== after.period
  );
}

/** True when the owner allowed the rest of this period for the budget (and, per run, the session). */
export function isAllowed(
  allowances: readonly BudgetAllowance[],
  budgetId: string,
  period: string,
  timezone: string,
  sessionId: string | null,
): boolean {
  return allowances.some(
    (a) =>
      a.budgetId === budgetId &&
      a.period === period &&
      a.timezone === timezone &&
      a.sessionId === sessionId,
  );
}

/** Allowances still about a current period of an existing budget, in this timezone. */
export function liveAllowances(
  allowances: readonly BudgetAllowance[],
  budgets: readonly UsageBudget[],
  today: string,
  timezone: string,
): BudgetAllowance[] {
  return allowances.filter((a) => {
    const b = budgets.find((x) => x.id === a.budgetId);
    return !!b && a.timezone === timezone && a.period === periodStart(b.period, today);
  });
}

/** What the evaluator needs about now. */
export interface BudgetClock {
  today: string;
  timezone: string;
  allowances: readonly BudgetAllowance[];
  /** Whether budgets with Stop stop work yet (F10b4). */
  enforced: boolean;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * Spend of the rows a budget counts in its current period (from `start` to `today`, local days,
 * as reports count them), all together or per session.
 */
function spendOf(
  budget: UsageBudget,
  rows: Iterable<PricedRow>,
  start: string,
  today: string,
  sessionId?: string,
): { total: number; bySession: Map<string, number> } {
  let total = 0;
  const bySession = new Map<string, number>();
  for (const r of rows) {
    if (r.day < start || r.day > today) continue;
    if (sessionId !== undefined && r.sessionId !== sessionId) continue;
    if (!budgetMatches(budget, rowSubject(r))) continue;
    total += r.costUsd;
    if (budget.perRun) bySession.set(r.sessionId, (bySession.get(r.sessionId) ?? 0) + r.costUsd);
  }
  return { total, bySession };
}

/**
 * Where a budget stands now (§8): its spend in its current period, its state, whether the owner
 * allowed the rest of the period, and whether it stops work. A run budget's figures are its
 * most-spending session's, and `runs` lists the sessions at or past its warning share.
 */
export function evaluateBudget(
  budget: UsageBudget,
  rows: Iterable<PricedRow>,
  clock: BudgetClock,
): BudgetStatus {
  const start = periodStart(budget.period, clock.today);
  const stops = clock.enforced && budget.enabled && budget.stop;
  const { total, bySession } = spendOf(budget, rows, start, clock.today);
  if (!budget.perRun) {
    const status = budgetStatus(budget, total, start);
    const allowed = isAllowed(clock.allowances, budget.id, start, clock.timezone, null);
    return {
      ...status,
      allowed,
      stopping: stops && status.state === "exceeded" && !allowed,
      held: ZERO_BUDGET_HELD,
      runs: [],
    };
  }
  const runs: BudgetRunStatus[] = [];
  let top = 0;
  for (const [sessionId, spent] of bySession) {
    top = Math.max(top, spent);
    const s = budgetStatus(budget, spent, start);
    if (s.state === "ok") continue;
    const allowed = isAllowed(clock.allowances, budget.id, start, clock.timezone, sessionId);
    runs.push({
      sessionId,
      spentUsd: s.spentUsd,
      percent: s.percent,
      state: s.state,
      stopping: stops && s.state === "exceeded" && !allowed,
    });
  }
  runs.sort((a, b) => b.spentUsd - a.spentUsd || a.sessionId.localeCompare(b.sessionId));
  return {
    ...budgetStatus(budget, top, start),
    allowed: false,
    stopping: runs.some((r) => r.stopping),
    held: ZERO_BUDGET_HELD,
    runs,
  };
}

/** Held-work counts per budget, and per session for run budgets. */
export interface HeldByBudget {
  total: BudgetHeldCounts;
  bySession: Map<string, BudgetHeldCounts>;
}

const addCount = (
  map: Map<string, HeldByBudget>,
  budgetId: string,
  sessionId: string | null,
  field: keyof BudgetHeldCounts,
) => {
  let entry = map.get(budgetId);
  if (!entry) {
    entry = { total: { ...ZERO_BUDGET_HELD }, bySession: new Map() };
    map.set(budgetId, entry);
  }
  entry.total[field] = (entry.total[field] ?? 0) + 1;
  if (sessionId) {
    const run = entry.bySession.get(sessionId) ?? { ...ZERO_BUDGET_HELD };
    run[field] = (run[field] ?? 0) + 1;
    entry.bySession.set(sessionId, run);
  }
};

/** Build per-budget held-work counts from held starts, messages and compactions. */
export function summarizeHeldWork(
  items: Iterable<{
    kind: "start" | "message" | "compact" | "video";
    heldBy?: readonly BudgetHold[];
  }>,
): Map<string, HeldByBudget> {
  const out = new Map<string, HeldByBudget>();
  for (const item of items) {
    if (!item.heldBy?.length) continue;
    const fields = {
      start: "starts",
      compact: "compactions",
      message: "messages",
      video: "videos",
    } as const;
    const field = fields[item.kind];
    for (const h of item.heldBy) addCount(out, h.budgetId, h.sessionId, field);
  }
  return out;
}

/**
 * What a budget has spent in its current period, unrounded: all its work, or (a run budget) one
 * session's. The figure a stop and a raised limit are judged on.
 */
export function budgetSpend(
  budget: UsageBudget,
  rows: Iterable<PricedRow>,
  clock: BudgetClock,
  sessionId: string | null,
): number {
  const start = periodStart(budget.period, clock.today);
  return spendOf(budget, rows, start, clock.today, sessionId ?? undefined).total;
}

/**
 * True when a budget stops this work now: on, with Stop, enforced, at or past its limit and not
 * allowed for the period (a run budget: for the session).
 */
export function budgetStopsNow(
  budget: UsageBudget,
  rows: Iterable<PricedRow>,
  clock: BudgetClock,
  sessionId: string | null,
): boolean {
  if (!clock.enforced || !budget.enabled || !budget.stop) return false;
  if (budget.perRun && !sessionId) return false;
  const start = periodStart(budget.period, clock.today);
  const sid = budget.perRun ? sessionId : null;
  if (isAllowed(clock.allowances, budget.id, start, clock.timezone, sid)) return false;
  return atLimit(budgetSpend(budget, rows, clock, sid), budget.limitUsd);
}

/** Names a budget's scope is described with. */
export interface BudgetNames {
  project(id: string): string;
  connection(key: string): string;
}

const ROLE_NAMES: Record<Role, string> = {
  orchestrator: "Orchestrator",
  pm: "Project manager",
  agent: "Agent",
};

/** A budget's scope in words: "Shop · Project manager · Sarvam AI · each session". */
export function budgetScopeLabel(budget: UsageBudget, names: BudgetNames): string {
  const parts = [budget.projectId ? names.project(budget.projectId) : "All projects"];
  if (budget.role) parts.push(ROLE_NAMES[budget.role]);
  if (budget.connection) parts.push(names.connection(budget.connection));
  if (budget.teamId) parts.push(`Team ${budget.teamId}`);
  if (budget.teamRunId) parts.push(`Team run ${budget.teamRunId.slice(0, 8)}`);
  if (budget.teamRoleId) parts.push(`Role template ${budget.teamRoleId}`);
  if (budget.perRun) parts.push("each session");
  return parts.join(" · ");
}

const usd = (n: number) => `$${n.toFixed(2)}`;

function matchesPremiumModel(model: string, premiumModels: readonly string[]): boolean {
  if (premiumModels.length === 0) return false;
  const normalized = model.trim().toLowerCase();
  return premiumModels.some((entry) => {
    const p = entry.trim().toLowerCase();
    return (
      p.length > 0 &&
      (normalized === p || normalized.startsWith(`${p}-`) || normalized.endsWith(`/${p}`))
    );
  });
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

/**
 * The budgets that stop a target's new work now, in the order they are saved, so clearing one
 * shows the next (§8, F10b). Nothing while budgets aren't enforced. A run budget counts the
 * target's session only, so a new start (no session) is never stopped by one.
 */
export function budgetHolds(
  budgets: readonly UsageBudget[],
  rows: Iterable<PricedRow>,
  target: BudgetTarget,
  clock: BudgetClock,
  names: BudgetNames,
): BudgetHold[] {
  if (!clock.enforced) return [];
  const list = [...rows];
  const holds: BudgetHold[] = [];
  for (const b of budgets) {
    if (!b.enabled || !b.stop || !budgetMatches(b, target)) continue;
    if (b.perRun && !target.sessionId) continue;
    const start = periodStart(b.period, clock.today);
    const sessionId = b.perRun ? target.sessionId : null;
    const { total } = spendOf(b, list, start, clock.today, sessionId ?? undefined);
    if (isAllowed(clock.allowances, b.id, start, clock.timezone, sessionId)) continue;
    const period = b.period === "daily" ? "Daily" : "Monthly";
    if (atLimit(total, b.limitUsd)) {
      holds.push({
        budgetId: b.id,
        periodStart: start,
        sessionId,
        spentUsd: round(total),
        limitUsd: b.limitUsd,
        reason: `${period} budget for ${budgetScopeLabel(b, names)}: ${usd(total)} of ${usd(b.limitUsd)}`,
      });
      continue;
    }
    const escLimit = b.escalationLimitUsd ?? null;
    if (
      escLimit !== null &&
      target.model &&
      matchesPremiumModel(target.model, b.premiumModels ?? []) &&
      atLimit(total, escLimit)
    ) {
      holds.push({
        budgetId: b.id,
        periodStart: start,
        sessionId,
        spentUsd: round(total),
        limitUsd: escLimit,
        reason: `Premium escalation limit for ${budgetScopeLabel(b, names)}: ${usd(total)} of ${usd(escLimit)} (budget ${usd(b.limitUsd)})`,
      });
    }
  }
  return holds;
}

/**
 * The current month's priced ledger rows, kept in memory so a check never prices a month of
 * turns again (§8, F10b): loaded once per month, timezone and prices, and kept up to date one
 * turn at a time as usage arrives. Daily budgets read today's rows from the same set.
 */
export class BudgetSpendIndex {
  private rows = new Map<string, PricedRow>();
  private key: string | null = null;
  private monthStart = "";
  /**
   * Whether every committed usage report reaches `update` (the service was started and not
   * stopped). While not, each read loads the month again, so nothing stale is ever counted.
   */
  listening = false;

  constructor(
    private readonly load: (from: string, to: string) => PricedRow[],
    private readonly one: (sessionId: string, turnId: string) => PricedRow | undefined,
  ) {}

  /**
   * The month's rows, loaded again when the month, timezone or prices changed. The whole month is
   * loaded (a turn dated later in it counts once its day comes); readers count up to today.
   */
  current(today: string, timezone: string, pricesKey: string): Iterable<PricedRow> {
    const monthStart = periodStart("monthly", today);
    const key = `${monthStart}|${timezone}|${pricesKey}`;
    if (key !== this.key || !this.listening) {
      this.rows = new Map();
      for (const r of this.load(monthStart, monthEnd(monthStart))) {
        if (r.day >= monthStart) this.rows.set(rowKey(r.sessionId, r.turnId), r);
      }
      this.key = key;
      this.monthStart = monthStart;
    }
    return this.rows.values();
  }

  /** One turn's usage changed: read it again (a turn from before this month stays out). */
  update(sessionId: string, turnId: string): void {
    if (this.key === null) return;
    const k = rowKey(sessionId, turnId);
    const r = this.one(sessionId, turnId);
    if (r && r.day >= this.monthStart) this.rows.set(k, r);
    else this.rows.delete(k);
  }

  /** Load everything again on the next read (the ledger was backfilled). */
  invalidate(): void {
    this.key = null;
  }
}

/** The last day of the month that starts on `monthStart`. */
function monthEnd(monthStart: string): string {
  const year = Number(monthStart.slice(0, 4));
  const month = Number(monthStart.slice(5, 7));
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

function rowKey(sessionId: string, turnId: string): string {
  return `${sessionId}\u0000${turnId}`;
}
