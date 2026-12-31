import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  type BillingMode,
  BudgetCreate,
  type BudgetHold,
  type BudgetPatch,
  BudgetPatchRequest,
  type BudgetStatus,
  type BudgetStopAnswer,
  type BudgetStopEpisode,
  type BudgetsResponse,
  type BudgetTarget,
  type InboxItem,
  isTimeZone,
  type JsonValue,
  type ProjectSpend,
  type RateLimitsResponse,
  type RateLimitWindow,
  type SessionUsage,
  UsageBudget,
  type UsageQuery,
  type UsageReport,
  UsageSettings,
  type UsageSettingsInit,
  type UsageSettingsResponse,
  UsageSettingsUpdate,
  ZERO_BUDGET_HELD,
} from "@agent-rishi/contracts";
import { and, eq, gte, inArray, lt } from "drizzle-orm";
import type { Db } from "../../db/client";
import { rowToInbox } from "../../db/rows";
import {
  automations,
  connections,
  githubPrs,
  inboxItems,
  projects,
  sessions,
} from "../../db/schema";
import { rateLimitWindows, usageLedger } from "../../db/schema-usage";
import type { EventStore } from "../../events/store";
import { writeJsonFile } from "../../json-file";
import { loadUserJsonFile } from "../../user-json-file";
import { badRequest, conflict, notFound, safely } from "../errors";
import { FILE_RESET_NOTICES, reportFileReset } from "../file-reset-notice";
import {
  addDays,
  dayKey,
  msUntilNextMidnight,
  type PricedRow,
  priceRows,
  totalsOf,
  utcWindow,
} from "./aggregate";
import { type AlertSpec, budgetAlerts, periodStart, rateLimitAlerts, toWindow } from "./alerts";
import { backfillUsageLedger } from "./backfill";
import {
  type BudgetClock,
  type BudgetNames,
  BudgetSpendIndex,
  budgetHolds,
  budgetScopeChanged,
  budgetScopeLabel,
  budgetSpend,
  budgetStopsNow,
  evaluateBudget,
  type HeldByBudget,
  liveAllowances,
} from "./budgets";
import { answerResolution, endEpisode, episodeKey, keyOf, round } from "./episode-helpers";
import { NO_SESSION } from "./ledger";
import { toLedgerRow } from "./ledger-row";
import { bundledPrices, findPrice } from "./prices";
import { buildReport, type ReportNames, toCsv } from "./report";
import {
  estimateTurnCostUsd,
  type PendingSpend,
  SpendReservationLedger,
} from "./spend-reservation";
import { subagentCosts } from "./subagents";
import { ranLocally, unpricedHold } from "./unpriced";

export interface UsageServiceOptions {
  db: Db;
  store: EventStore;
  /** `usage-settings.json` in the data directory. */
  settingsFile: string;
  /** How each provider is paid for (from login detection). */
  billing?: () => Promise<Record<string, BillingMode>>;
  videoConnections?: () => readonly { id: string; label: string }[];
  /** Whether a connection's models run on this computer or network. */
  localConnection?: (id: string) => boolean;
  /** The model a provider's CLI runs when none is chosen, as the runner lists it. */
  defaultModel?: (provider: string) => string | undefined;
  pendingSpend?: () => Iterable<PendingSpend>;
  /** Delay before checking budgets and limits after usage arrives (default 1.5 s). */
  alertDelayMs?: number;
  /** Whether budgets with Stop stop work (§8, F10b). Enabled by default. */
  enforceBudgets?: boolean;
  now?: () => number;
  log?: (message: string) => void;
}

/** Usage and cost reports, budgets and rate-limit alerts (§12.6), over the usage ledger. */
export class UsageService {
  private alertTimer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: (() => void) | undefined;
  private cachedSettings: UsageSettings | undefined;
  /** The settings file's content as last read or written, to tell a hand edit apart. */
  private fileStamp: string | undefined;
  /** Usage events are being delivered: a reset notice waits until they are (event order). */
  private delivering = false;
  private dayTimer: ReturnType<typeof setInterval> | undefined;
  private midnightTimer: ReturnType<typeof setTimeout> | undefined;
  private stopsTimer: ReturnType<typeof setImmediate> | undefined;
  private releaseHook:
    | {
        onReleaseDue: () => void;
        heldByBudget: () => Map<string, HeldByBudget>;
      }
    | undefined;
  private badZone: string | undefined;
  private lastDay: string | undefined;
  /** The month's priced turns, for budgets (§8, F10b). */
  private readonly spend = new BudgetSpendIndex(
    (from, to) => this.rows(from, to),
    (sessionId, turnId) => this.row(sessionId, turnId),
  );
  private readonly reservations: SpendReservationLedger;

  constructor(private readonly opts: UsageServiceOptions) {
    this.reservations = new SpendReservationLedger(undefined, opts.pendingSpend);
  }

  /** Connect `BudgetRelease` once wired (§8, F10b): triggers release sweeps and summarizes held work. */
  setReleaseHook(hook: {
    onReleaseDue: () => void;
    heldByBudget: () => Map<string, HeldByBudget>;
  }): void {
    this.releaseHook = hook;
  }

  /** Backfill turns from before the ledger, then watch usage for budgets and limits. */
  start(): void {
    const added = backfillUsageLedger(this.opts.db);
    if (added > 0) this.opts.log?.(`usage: backfilled ${added} turns into the ledger`);
    this.spend.invalidate();
    this.spend.listening = true;
    this.unsubscribe = this.opts.store.subscribe((batch) => {
      let usage = false;
      for (const e of batch) {
        if (e.type === "usage.video.recorded") {
          usage = true;
          const { jobId } = e.payload as { jobId: string };
          if (e.sessionId) this.spend.update(e.sessionId, `video:${jobId}`);
          continue;
        }
        if (e.type === "usage.utility.recorded") {
          usage = true;
          const { jobId } = e.payload as { jobId: string };
          this.spend.update(NO_SESSION, `utility:${jobId}`);
          continue;
        }
        if (e.type !== "agent.usage.updated") continue;
        usage = true;
        if (e.sessionId) this.reservations.releaseSession(e.sessionId);
        const turnId = (e.payload as { turnId?: string }).turnId;
        if (e.sessionId && turnId) this.spend.update(e.sessionId, turnId);
      }
      if (!usage) return;
      this.scheduleAlerts();
      // A stop that takes effect or clears is noticed at each committed batch (so a clear and a
      // new stop between two ticks are two episodes); its Inbox item follows on the next tick.
      if (this.enforced()) {
        this.delivering = true;
        try {
          this.observeStops();
        } catch (error) {
          this.opts.log?.(`usage: budget stop check failed: ${String(error)}`);
        } finally {
          this.delivering = false;
        }
      }
      this.scheduleStops();
      if (this.enforced()) this.releaseHook?.onReleaseDue();
    });
    if (!this.enforced()) return;
    // A new day or month starts new budget periods even when no usage arrives: schedule the exact
    // local midnight in the usage timezone, plus a periodic fallback. Settings aren't read at
    // start while budgets aren't enforced, as before.
    this.lastDay = this.today();
    this.scheduleMidnight();
    this.dayTimer = setInterval(() => {
      safely("usage: new day", this.opts.log, () => {
        const day = this.today();
        if (day !== this.lastDay) this.onDayRolledOver(day);
      });
    }, DAY_CHECK_MS);
    this.dayTimer.unref?.();
    // Stop episodes and their Inbox items are reconciled at start (an episode written before its
    // item, a kept one whose item stayed open, a period that ended while the server was off), and
    // any eligible held work is released right after reconciliation.
    this.reconcileQuietly(false);
    this.scheduleAlerts();
  }

  stop(): void {
    this.unsubscribe?.();
    this.spend.listening = false;
    if (this.alertTimer) clearTimeout(this.alertTimer);
    if (this.stopsTimer) clearImmediate(this.stopsTimer);
    if (this.dayTimer) clearInterval(this.dayTimer);
    if (this.midnightTimer) clearTimeout(this.midnightTimer);
    this.alertTimer = undefined;
    this.stopsTimer = undefined;
    this.dayTimer = undefined;
    this.midnightTimer = undefined;
  }

  private scheduleMidnight(): void {
    if (this.midnightTimer) clearTimeout(this.midnightTimer);
    this.midnightTimer = undefined;
    if (!this.enforced()) return;
    const delay = msUntilNextMidnight(this.now(), this.timezone());
    this.midnightTimer = setTimeout(() => {
      this.midnightTimer = undefined;
      safely("usage: new day", this.opts.log, () => {
        this.onDayRolledOver(this.today());
        this.scheduleMidnight();
      });
    }, delay);
    this.midnightTimer.unref?.();
  }

  private onDayRolledOver(day: string): void {
    this.lastDay = day;
    this.scheduleAlerts();
    this.scheduleStops();
    this.releaseHook?.onReleaseDue();
  }

  // ---------------------------------------------------------------- settings

  settings(): UsageSettings {
    if (!this.cachedSettings) {
      const value = this.readFile();
      this.cachedSettings = value;
      this.fileStamp = JSON.stringify(value);
    }
    return this.cachedSettings;
  }

  /** The settings file as it is (a broken file is kept as a copy before anything overwrites it). */
  private readFile(): UsageSettings {
    const { value, reset } = loadUserJsonFile(this.opts.settingsFile, UsageSettings);
    const { store, log } = this.opts;
    if (reset) {
      const report = () => reportFileReset(reset, FILE_RESET_NOTICES.usageSettings, { store, log });
      // Read while usage events are delivered: the notice follows them, so every listener sees
      // events in order.
      if (this.delivering) {
        setImmediate(() => {
          try {
            report();
          } catch (error) {
            this.opts.log?.(`usage: reset notice failed: ${String(error)}`);
          }
        });
      } else report();
    }
    return value;
  }

  /**
   * The settings with the file read again, so a hand edit is seen (§8, F10b). A hand edit is a new
   * revision even if it left the number as it was, so a change made on what was read before it is
   * refused; and like the owner's edits, it ends the stop state of a budget it changed (see
   * `withOwnerFields`). It is written back at once with that revision, so the revision a client
   * is given is the file's, and a later hand edit is compared with this one.
   */
  private reload(): UsageSettings {
    const before = this.cachedSettings;
    if (!before) return this.settings();
    const fresh = this.readFile();
    const stamp = JSON.stringify(fresh);
    if (stamp === this.fileStamp) return before;
    const edited = this.withOwnerFields(
      { ...fresh, budgets: before.budgets, timezone: before.timezone },
      fresh,
    );
    const next = UsageSettings.parse({
      ...edited,
      revision: Math.max(fresh.revision, nextRevision(before.revision)),
    });
    this.writeSettings(next);
    if ((before.timezone ?? null) !== (next.timezone ?? null)) {
      this.lastDay = this.today();
      this.scheduleMidnight();
    }
    // Judged again on the edit, even if the request that saw it is refused.
    this.scheduleAlerts();
    this.scheduleStops();
    if (this.enforced()) this.releaseHook?.onReleaseDue();
    return next;
  }

  /** Write the settings and remember them as the file's content. */
  private writeSettings(next: UsageSettings): void {
    writeJsonFile(this.opts.settingsFile, next);
    this.cachedSettings = next;
    this.fileStamp = JSON.stringify(next);
  }

  settingsResponse(): UsageSettingsResponse {
    return {
      settings: this.settings(),
      bundledPrices: bundledPrices(),
      enforced: this.enforced(),
    };
  }

  /** Whether budgets with Stop stop work yet (§8, F10b). */
  enforced(): boolean {
    return this.opts.enforceBudgets ?? true;
  }

  /**
   * Replace the owner's settings (prices, budgets, warning level, timezone) without a revision
   * check, keeping the server's allowances and stop episodes (start-up and tests). The API saves
   * through `updateSettings`.
   */
  saveSettings(input: UsageSettingsInit): UsageSettingsResponse {
    const parsed = UsageSettings.safeParse(input);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? "Invalid settings");
    const { prices, budgets, rateLimitWarnPercent, timezone } = parsed.data;
    this.commit((current) =>
      this.withOwnerFields(current, { prices, budgets, rateLimitWarnPercent, timezone }),
    );
    return this.settingsResponse();
  }

  /**
   * `PUT /api/usage/settings`: all of the owner's settings as read at `revision`; refused with
   * `409 settings_changed` if the file changed since. Allowances and stop episodes are the
   * server's: what the client sends of them is ignored, but a budget whose scope or period
   * changed loses its own, and a new timezone ends them all (a period is its first day in its
   * timezone).
   */
  updateSettings(input: unknown): UsageSettingsResponse {
    const parsed = UsageSettingsUpdate.safeParse(input);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? "Invalid settings");
    const { revision, ...fields } = parsed.data;
    this.commit((current) => this.withOwnerFields(current, fields), { expect: revision });
    return this.settingsResponse();
  }

  /** `POST /api/usage/budgets`: add a budget (Stop on unless said); the server gives its id. */
  addBudget(input: unknown): UsageSettingsResponse {
    const parsed = BudgetCreate.safeParse(input);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? "Invalid budget");
    const budget = { ...parsed.data, id: `budget-${randomUUID()}` };
    this.commit((current) => ({ ...current, budgets: [...current.budgets, budget] }));
    return this.settingsResponse();
  }

  /** `PATCH /api/usage/budgets/:id`: change some of a budget's fields, on the revision read. */
  updateBudget(id: string, input: unknown): UsageSettingsResponse {
    const parsed = BudgetPatchRequest.safeParse(input);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? "Invalid budget");
    const { revision, ...patch } = parsed.data;
    this.commit((current) => this.patched(current, id, patch), { expect: revision });
    return this.settingsResponse();
  }

  /** `DELETE /api/usage/budgets/:id?revision=`. */
  removeBudget(id: string, revision: number): UsageSettingsResponse {
    this.commit(
      (current) => {
        if (!current.budgets.some((b) => b.id === id)) throw noBudget(id);
        const budgets = current.budgets.filter((b) => b.id !== id);
        return this.withOwnerFields(current, { ...current, budgets });
      },
      { expect: revision },
    );
    return this.settingsResponse();
  }

  /** `POST /api/usage/budgets/:id/limit`: a new limit for a budget, on the revision read. */
  raiseBudget(id: string, limitUsd: number, revision: number): UsageSettingsResponse {
    this.commit((current) => this.patched(current, id, { limitUsd }), { expect: revision });
    return this.settingsResponse();
  }

  /**
   * `POST /api/usage/budgets/:id/allow`: allow the rest of the budget's current period (a run
   * budget: one session's), so it doesn't stop that work again until the next period. Only
   * while budgets that stop work are enforced.
   */
  allowBudget(id: string, sessionId: string | null, revision: number): UsageSettingsResponse {
    this.assertEnforced();
    this.commit((current) => this.allowed(current, id, sessionId), { expect: revision });
    return this.settingsResponse();
  }

  /** `current` with a budget's fields changed. */
  private patched(current: UsageSettings, id: string, patch: BudgetPatch): UsageSettings {
    if (!current.budgets.some((b) => b.id === id)) throw noBudget(id);
    const budgets = current.budgets.map((b) =>
      b.id === id ? UsageBudget.parse({ ...b, ...patch }) : b,
    );
    return this.withOwnerFields(current, { ...current, budgets });
  }

  /** `current` with the rest of a budget's period allowed (a run budget: one session's). */
  private allowed(current: UsageSettings, id: string, sessionId: string | null): UsageSettings {
    const budget = current.budgets.find((b) => b.id === id);
    if (!budget) throw noBudget(id);
    if (budget.perRun && !sessionId) {
      throw badRequest("A budget for each session is allowed one session at a time");
    }
    const allowance = {
      budgetId: id,
      period: periodStart(budget.period, this.today()),
      timezone: this.timezone(),
      sessionId: budget.perRun ? sessionId : null,
    };
    const allowances = current.allowances.filter(
      (a) =>
        !(
          a.budgetId === allowance.budgetId &&
          a.period === allowance.period &&
          a.timezone === allowance.timezone &&
          a.sessionId === allowance.sessionId
        ),
    );
    return { ...current, allowances: [...allowances, allowance] };
  }

  private assertEnforced(): void {
    if (!this.enforced()) {
      throw conflict(
        "Budgets don't stop work yet, so there is nothing to allow or answer.",
        "budgets_not_enforced",
      );
    }
  }

  /**
   * Write a change made on the stored settings, one at a time (§8, F10b). The file is read again
   * first, so a hand edit is seen; `expect` is the revision the change was made on, refused with
   * `409 settings_changed` if the settings moved since. The new revision is the stored one plus
   * one. Budgets that stop work are reconciled at once (a change that clears a stop ends its
   * episode); once the change is written it stands, so a failure there is logged, not returned,
   * and the next check repairs it.
   */
  private commit(
    change: (current: UsageSettings) => UsageSettings,
    opts: { expect?: number; reconcile?: boolean } = {},
  ): UsageSettings {
    const current = this.reload();
    if (opts.expect !== undefined && opts.expect !== current.revision) throw settingsChanged();
    const changed = change(current);
    if (changed === current) return current;
    const ids = changed.budgets.map((b) => b.id);
    if (new Set(ids).size !== ids.length) throw badRequest("Budget ids must be unique");
    // A change that changes nothing (an empty patch, a PUT of what is stored) writes nothing.
    const same = UsageSettings.parse({ ...changed, revision: current.revision });
    if (JSON.stringify(same) === JSON.stringify(current)) return current;
    const next = UsageSettings.parse({ ...changed, revision: nextRevision(current.revision) });
    this.writeSettings(next);
    if ((current.timezone ?? null) !== (next.timezone ?? null)) {
      this.lastDay = this.today();
      this.scheduleMidnight();
    }
    this.scheduleAlerts();
    if (opts.reconcile !== false) this.reconcileQuietly();
    if (this.enforced()) this.releaseHook?.onReleaseDue();
    return next;
  }

  /**
   * The owner's fields over `current`, keeping the server's: allowances and stop episodes of a
   * budget that was removed, or whose scope or period changed, are dropped (its open stop items
   * are settled as it is reconciled), and a new timezone drops them all. A new limit ends the
   * budget's episodes too, so a stop asked about at the old limit is asked again at the new one;
   * its allowance stays (the rest of the period was allowed, whatever the limit). This holds
   * whether or not budgets are enforced: a budget's stop state follows its edits.
   */
  private withOwnerFields(
    current: UsageSettings,
    fields: Pick<UsageSettings, "prices" | "budgets" | "rateLimitWarnPercent" | "timezone"> &
      Partial<Pick<UsageSettings, "failClosedUnpriced" | "inrPerUsd">>,
  ): UsageSettings {
    const keeps = (budgetId: string) => {
      const before = current.budgets.find((b) => b.id === budgetId);
      const after = fields.budgets.find((b) => b.id === budgetId);
      return !!before && !!after && !budgetScopeChanged(before, after);
    };
    const sameLimit = (budgetId: string) =>
      current.budgets.find((b) => b.id === budgetId)?.limitUsd ===
      fields.budgets.find((b) => b.id === budgetId)?.limitUsd;
    const sameZone = (fields.timezone ?? null) === (current.timezone ?? null);
    return {
      ...current,
      prices: fields.prices,
      budgets: fields.budgets,
      rateLimitWarnPercent: fields.rateLimitWarnPercent,
      timezone: fields.timezone,
      failClosedUnpriced: fields.failClosedUnpriced ?? current.failClosedUnpriced,
      inrPerUsd: fields.inrPerUsd ?? current.inrPerUsd,
      allowances: sameZone ? current.allowances.filter((a) => keeps(a.budgetId)) : [],
      episodes: current.episodes.map((e) =>
        e.state !== "cleared" && (!sameZone || !keeps(e.budgetId) || !sameLimit(e.budgetId))
          ? endEpisode(e)
          : e,
      ),
    };
  }

  /**
   * The timezone days and months are counted in: the settings' own, or the machine's when unset
   * or not one this machine knows (a hand-edited file), which is logged once.
   */
  timezone(): string {
    const machine = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const zone = this.settings().timezone;
    if (!zone) return machine;
    if (isTimeZone(zone)) return zone;
    if (this.badZone !== zone) {
      this.badZone = zone;
      this.opts.log?.(`usage: timezone "${zone}" isn't known here; counting days in ${machine}`);
    }
    return machine;
  }

  today(): string {
    return dayKey(this.now(), this.timezone());
  }

  // ---------------------------------------------------------------- reports

  async report(q: UsageQuery): Promise<UsageReport> {
    if (q.from > q.to) throw badRequest("`from` must not be after `to`");
    const length = Math.round((Date.parse(q.to) - Date.parse(q.from)) / 86_400_000) + 1;
    const rows = this.rows(addDays(q.from, -length), q.to);
    return buildReport(
      rows,
      q,
      this.timezone(),
      this.names(rows),
      await this.billing(),
      this.settings().prices,
    );
  }

  csv(q: UsageQuery): string {
    const rows = this.rows(q.from, q.to);
    return toCsv(rows, q, this.names(rows));
  }

  async sessionUsage(sessionId: string): Promise<SessionUsage> {
    const raw = this.opts.db
      .select()
      .from(usageLedger)
      .where(eq(usageLedger.sessionId, sessionId))
      .all();
    const prices = this.settings().prices;
    const rows = priceRows(raw.map(toLedgerRow), prices, this.timezone());
    rows.sort((a, b) => a.ts.localeCompare(b.ts));
    const session = this.opts.db
      .select({ provider: sessions.provider, model: sessions.model })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    const provider = rows[0]?.provider ?? session?.provider;
    const billing = provider ? ((await this.billing())[provider] ?? "unknown") : "unknown";
    return {
      sessionId,
      totals: totalsOf(rows),
      billing,
      turns: rows.map((r) => ({
        turnId: r.turnId,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cacheReadTokens: r.cacheReadTokens,
        cacheWriteTokens: r.cacheWriteTokens,
        reasoningTokens: r.reasoningTokens,
        costUsd: r.costUsd,
        costSource: r.costSource,
      })),
      // Display only: what each subagent cost, for its card (§7.3); never part of the totals.
      subagents: session ? subagentCosts(this.opts.db, sessionId, session, prices) : [],
    };
  }

  async projectSpend(projectId: string): Promise<ProjectSpend> {
    const today = this.today();
    const first = addDays(today, -13);
    const monthStart = periodStart("monthly", today);
    const from = [monthStart, first].sort()[0] ?? first;
    const rows = this.rows(from, today).filter((r) => r.projectId === projectId);
    const sumWhere = (pred: (r: PricedRow) => boolean) =>
      round(rows.filter(pred).reduce((a, r) => a + r.costUsd, 0));
    const daily = Array.from({ length: 14 }, (_, i) => addDays(first, i)).map((d) =>
      sumWhere((r) => r.day === d),
    );
    const byModel = new Map<string, number>();
    for (const r of rows) byModel.set(r.model, (byModel.get(r.model) ?? 0) + r.costUsd);
    const topModel = [...byModel.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const billing = await this.billing();
    return {
      projectId,
      todayUsd: sumWhere((r) => r.day === today),
      last7Usd: sumWhere((r) => r.day >= addDays(today, -6)),
      monthUsd: sumWhere((r) => r.day >= monthStart),
      estimated: rows.some((r) => r.costSource !== "reported"),
      dailyUsd: daily,
      topModel,
      budgets: this.budgetStatuses().filter((b) => b.budget.projectId === projectId),
      billing: Object.fromEntries(
        [...new Set(rows.map((r) => r.provider))].map((p) => [p, billing[p] ?? "unknown"]),
      ),
    };
  }

  /**
   * Spend (USD) and tokens since a local day, for a project or everything, optionally only of
   * some sessions (factory limits).
   */
  spendSince(
    day: string,
    projectId?: string,
    sessionIds?: ReadonlySet<string>,
  ): { usd: number; tokens: number; unpriced: number } {
    const rows = this.rows(day, this.today()).filter(
      (r) =>
        r.day >= day &&
        (!projectId || r.projectId === projectId) &&
        (!sessionIds || sessionIds.has(r.sessionId)),
    );
    const t = totalsOf(rows);
    const tokensOf = (r: typeof t | PricedRow) =>
      r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
    return {
      usd: t.costUsd,
      tokens: tokensOf(t),
      unpriced: rows.filter(
        (r) => r.costSource === "unpriced" && tokensOf(r) > 0 && !this.ranLocally(r),
      ).length,
    };
  }

  private ranLocally(row: PricedRow): boolean {
    return ranLocally(row, this.opts.localConnection);
  }

  /**
   * Priced ledger turns of these sessions, all time (a factory item's cost): indexed by the
   * ledger's primary key, read in chunks so no query has too many parameters.
   */
  turnsOf(sessionIds: ReadonlySet<string>): Array<PricedRow & { local: boolean }> {
    const ids = [...sessionIds];
    const raw: Array<typeof usageLedger.$inferSelect> = [];
    for (let i = 0; i < ids.length; i += SESSION_CHUNK) {
      const chunk = ids.slice(i, i + SESSION_CHUNK);
      raw.push(
        ...this.opts.db
          .select()
          .from(usageLedger)
          .where(inArray(usageLedger.sessionId, chunk))
          .all(),
      );
    }
    const rows = priceRows(raw.map(toLedgerRow), this.settings().prices, this.timezone());
    return rows.map((row) => ({ ...row, local: this.ranLocally(row) }));
  }

  /** How each provider is paid for (login detection), for "API-equivalent" figures. */
  providerBilling(): Promise<Record<string, BillingMode>> {
    return this.billing();
  }

  /** The latest reading of every provider's rate-limit windows (the factory's availability). */
  rateLimitWindows(): RateLimitWindow[] {
    const now = this.now();
    return this.opts.db
      .select()
      .from(rateLimitWindows)
      .all()
      .map((r) => toWindow(r, now))
      .sort((a, b) => a.provider.localeCompare(b.provider) || a.windowId.localeCompare(b.windowId));
  }

  async limits(): Promise<RateLimitsResponse> {
    return {
      windows: this.rateLimitWindows(),
      warnPercent: this.settings().rateLimitWarnPercent,
      billing: await this.billing(),
    };
  }

  budgets(): BudgetsResponse {
    return { budgets: this.budgetStatuses(), revision: this.settings().revision };
  }

  /** Whether `provider/model` has either a user override or bundled `ModelPrice`. */
  isModelPriced(provider: string, model: string): boolean {
    return findPrice(provider, model, this.settings().prices) !== null;
  }

  /** Reserves a conservative turn spend estimate before dispatch; released on usage report. */
  reserveSpend(key: string, target: BudgetTarget, amountUsd?: number): number {
    const usd = amountUsd ?? estimateTurnCostUsd(target, this.settings().prices);
    this.reservations.reserve(key, target, usd, this.now());
    return usd;
  }

  /** Releases an active pre-dispatch spend reservation. */
  releaseSpend(key: string): void {
    this.reservations.release(key);
  }

  /**
   * The budgets that stop a target's new work now (§8, F10b), in the order they are saved.
   * Nothing, without reading settings, while budgets aren't enforced.
   */
  budgetGate(target: BudgetTarget): BudgetHold[] {
    if (!this.enforced()) return [];
    const settings = this.reload(); // A hand edit is what holds are judged on.
    const clock = this.clock(settings);
    const rows = () => this.monthRows(clock, settings);
    const unpriced = unpricedHold(
      ...([settings, target, clock, rows] as const),
      this.opts.localConnection,
      this.opts.defaultModel,
    );
    if (!settings.budgets.some((budget) => budget.stop)) return unpriced ? [unpriced] : [];
    const nowMs = this.now();
    const holds = budgetHolds(settings.budgets, rows(), target, clock, this.budgetNames(), (b) =>
      this.reservations.reservedFor(b, target, nowMs),
    );
    return unpriced ? [unpriced, ...holds] : holds;
  }

  /**
   * Raise inbox items for budgets and rate-limit windows that crossed their thresholds. Every
   * figure is read after the billing lookup, from one snapshot of the file read again.
   */
  async checkAlerts(): Promise<InboxItem[]> {
    const limits = await this.limits();
    this.reload(); // A hand edit made meanwhile is what alerts and stops are judged on.
    const names = this.budgetNames();
    const specs = [
      ...budgetAlerts(this.budgetStatuses(), names.project, {
        connectionName: names.connection,
        enforced: this.enforced(),
      }),
      ...rateLimitAlerts(limits.windows, this.settings().rateLimitWarnPercent),
    ];
    return [...this.raise(specs), ...this.reconcileStops()];
  }

  // ---------------------------------------------------------------- budget stops

  /**
   * `POST /api/inbox/:id/budget`: the owner's answer to a budget that stopped work (§8, F10b).
   * Checked against the item's stop episode as it is now, in the same write that applies it (see
   * `liveStop`). A raised limit must be above what is spent, unrounded. Raise and allow end the
   * episode; keep ends the question for it. The answer is written with the episode, and its item
   * closed with it as the stops are reconciled. Only while budgets that stop work are enforced.
   */
  answerBudgetStop(item: InboxItem, answer: BudgetStopAnswer): InboxItem {
    if (item.kind !== "budget_stop" || !item.budget) {
      throw badRequest("Not a budget stop", "not_budget_stop");
    }
    if (item.status !== "open") throw conflict("This was already answered", "already_answered");
    this.assertEnforced();
    // An answer already written (its item not closed yet) is applied first, and wins.
    this.reconcileQuietly();
    this.reload(); // What is written now, even if the pass failed before reading it.
    const now = this.findItem(item.id);
    if (now?.status !== "open" || this.closeAsWritten(now)) {
      throw conflict("This was already answered", "already_answered");
    }
    this.commit((current) => {
      const live = this.liveStop(current, item);
      if (!live) throw staleAnswer();
      const { episode, budget, clock, rows } = live;
      const end = (next: UsageSettings, state: BudgetStopEpisode["state"]) => ({
        ...next,
        episodes: next.episodes.map((e) =>
          e.id === episode.id ? { ...e, state, answer, dismissed: false } : e,
        ),
      });
      if (answer.decision === "keep") return end(current, "kept");
      if (answer.decision === "allow") {
        return end(this.allowed(current, budget.id, episode.sessionId), "cleared");
      }
      const spent = budgetSpend(budget, rows, clock, budget.perRun ? episode.sessionId : null);
      if (!(answer.limitUsd > spent)) {
        throw badRequest(
          `Raise the limit above what is spent ($${spent.toFixed(2)})`,
          "limit_too_low",
        );
      }
      return end(this.patched(current, budget.id, { limitUsd: answer.limitUsd }), "cleared");
    });
    return this.findItem(item.id) ?? item;
  }

  /**
   * Dismissing a budget stop keeps it stopped (§8, F10b). An answer already written for it is
   * applied instead. Otherwise, if the stop is still live (checked in the write, as for an answer),
   * its episode is kept with the dismissal written alongside, and its item closed from that as the
   * stops are reconciled; a stop that is over is only closed. Refused while budgets aren't
   * enforced (their items aren't listed then).
   */
  keepBudgetStop(item: InboxItem): InboxItem {
    if (item.status !== "open") return item;
    this.assertEnforced();
    this.reconcileQuietly();
    this.reload(); // What is written now, even if the pass failed before reading it.
    const fresh = this.findItem(item.id);
    if (fresh?.status !== "open") return fresh ?? item;
    // An answer written for it, not yet applied (a failed pass): that answer closes it.
    const written = this.closeAsWritten(fresh);
    if (written) return written;
    let kept = false;
    this.commit((current) => {
      const live = this.liveStop(current, fresh);
      if (!live) return current;
      kept = true;
      const id = live.episode.id;
      return {
        ...current,
        episodes: current.episodes.map((e) =>
          e.id === id
            ? {
                ...e,
                state: "kept" as const,
                answer: { decision: "keep" as const },
                dismissed: true,
              }
            : e,
        ),
      };
    });
    if (!kept) return this.closeItem(fresh, { decision: "keep" }, "dismissed");
    return this.findItem(item.id) ?? fresh;
  }

  /**
   * Close an open item with the answer written for its ended episode (resolved, or as a dismissal
   * dismissed; kept without one: dismissed). Undefined when its episode has none to apply.
   */
  private closeAsWritten(item: InboxItem): InboxItem | undefined {
    const e = this.settings().episodes.find((x) => x.inboxItemId === item.id);
    if (!e || e.state === "open") return undefined;
    if (e.answer) {
      return this.closeItem(
        item,
        answerResolution(e.answer),
        e.dismissed ? "dismissed" : "resolved",
      );
    }
    if (e.state === "kept") return this.closeItem(item, { decision: "keep" }, "dismissed");
    return undefined;
  }

  /**
   * The stop an Inbox item asks about, if it still stands as the item shows it: the item is its
   * episode's, the episode open in the current period at the limit the item shows, and the budget
   * still stops that work (a stop that cleared another way is over).
   */
  private liveStop(current: UsageSettings, item: InboxItem) {
    const ref = item.budget;
    if (!ref) return null;
    const episode = current.episodes.find((e) => e.id === ref.episodeId);
    const budget = current.budgets.find((b) => b.id === ref.budgetId);
    if (!episode || !budget) return null;
    const clock = this.clock(current);
    const rows = [...this.monthRows(clock, current)];
    const live =
      episode.inboxItemId === item.id &&
      episode.state === "open" &&
      episode.timezone === clock.timezone &&
      episode.period === periodStart(budget.period, clock.today) &&
      episode.limitUsd === budget.limitUsd &&
      ref.limitUsd === budget.limitUsd &&
      budgetStopsNow(budget, rows, clock, episode.sessionId);
    return live ? { episode, budget, clock, rows } : null;
  }

  /** Reconcile stops on the next tick (after usage arrived, or a new day). */
  private scheduleStops(): void {
    if (!this.enforced() || this.stopsTimer) return;
    this.stopsTimer = setImmediate(() => {
      this.stopsTimer = undefined;
      this.reconcileQuietly();
    });
  }

  /** Reconcile stops, logging a failure: what was written stands, and the next pass repairs it. */
  private reconcileQuietly(release = true): void {
    try {
      this.reconcileStops(release);
    } catch (error) {
      this.opts.log?.(`usage: budget stop check failed: ${String(error)}`);
    }
  }

  /**
   * Step 1 of reconciling stops (enforced only), from the file read again and the budgets as they
   * are now: a stop that took effect starts an episode, and one that cleared ends its episode, in
   * one write. Returns the stops found, by episode key; null when the file was edited meanwhile
   * (nothing was written, and the pass runs again from the edit).
   */
  private observeStops(): Map<string, Stopping> | null {
    const stopping = new Map<string, Stopping>();
    if (!this.enforced()) return stopping;
    const settings = this.reload();
    if (!settings.budgets.some((budget) => budget.stop) && settings.episodes.length === 0)
      return stopping;
    const clock = this.clock(settings);
    const rows = [...this.monthRows(clock, settings)];
    for (const s of settings.budgets.map((b) => evaluateBudget(b, rows, clock))) {
      if (!s.budget.perRun && s.stopping) {
        stopping.set(episodeKey(s.budget.id, s.periodStart, clock.timezone, null), {
          status: s,
          sessionId: null,
          spentUsd: s.spentUsd,
        });
      }
      for (const r of s.runs) {
        if (!r.stopping) continue;
        stopping.set(episodeKey(s.budget.id, s.periodStart, clock.timezone, r.sessionId), {
          status: s,
          sessionId: r.sessionId,
          spentUsd: r.spentUsd,
        });
      }
    }
    const live = settings.episodes.filter((e) => e.state !== "cleared");
    const ended = new Set(live.filter((e) => !stopping.has(keyOf(e))).map((e) => e.id));
    const known = new Set(live.map(keyOf));
    const now = new Date(this.now()).toISOString();
    const fresh: BudgetStopEpisode[] = [];
    for (const [key, stop] of stopping) {
      if (known.has(key)) continue;
      const id = randomUUID();
      fresh.push({
        id,
        budgetId: stop.status.budget.id,
        period: stop.status.periodStart,
        timezone: clock.timezone,
        sessionId: stop.sessionId,
        limitUsd: stop.status.budget.limitUsd,
        startedAt: now,
        state: "open",
        inboxItemId: `inbox:usage:stop:${id}`,
        answer: null,
        dismissed: false,
      });
    }
    if (fresh.length > 0 || ended.size > 0) {
      const written = this.commitState({
        ...settings,
        episodes: [
          ...settings.episodes.map((e) => (ended.has(e.id) ? endEpisode(e) : e)),
          ...fresh,
        ],
      });
      if (!written) return null;
    }
    return stopping;
  }

  /**
   * Stop episodes from the budgets as they are now (enforced only; while not, nothing is read or
   * changed). In order, so a crash between steps is repaired by the next pass:
   * 1. a stop that took effect starts an episode, and one that cleared ends its episode, in one
   *    write (`observeStops`);
   * 2. every episode's item is made to match it: an open episode without its item gets it; a
   *    kept or ended one's open item is closed with the answer written with the episode (kept
   *    without one: dismissed; ended without one: settled); an open episode whose item was closed
   *    anyway is kept;
   * 3. only then are ended episodes of past months, whose items are closed, forgotten, and
   *    allowances of past periods dropped.
   * A kept episode isn't asked again until it clears and stops again.
   */
  private reconcileStops(release = true): InboxItem[] {
    if (!this.enforced()) return [];
    const stopping = this.observeStops();
    if (!stopping) return [];
    const names = this.budgetNames();
    const now = new Date(this.now()).toISOString();
    // 2. Items follow their episodes: open budget stop items in one query, and the items of open
    // episodes (whether they exist) in a batched lookup, so settled history isn't read again.
    const episodes = this.settings().episodes;
    const open = this.openStopItems();
    const ofOpen = this.findItems(
      episodes.filter((e) => e.state === "open").map((e) => e.inboxItemId),
    );
    const referenced = new Set(episodes.map((e) => e.inboxItemId));
    const created: InboxItem[] = [];
    const orphaned = new Set<string>();
    const close = (item: InboxItem, resolution: JsonValue, status?: "resolved" | "dismissed") => {
      open.delete(item.id);
      this.closeItem(item, resolution, status);
    };
    const settled = { by: "agent-rishi", note: "The budget no longer stops this work." };
    for (const e of episodes) {
      if (e.state === "open") {
        const item = ofOpen.get(e.inboxItemId);
        const stop = stopping.get(keyOf(e));
        if (!item && stop) created.push(this.stopItem(e, stop, names, now));
        else if (item && item.status !== "open") orphaned.add(e.id);
        continue;
      }
      const item = open.get(e.inboxItemId);
      if (!item) continue;
      open.delete(item.id);
      if (!this.closeAsWritten(item)) this.closeItem(item, settled);
    }
    // An open item no episode refers to (its episode was lost, as with a reset file) is settled.
    for (const item of [...open.values()]) {
      if (!referenced.has(item.id)) close(item, settled);
    }
    if (created.length > 0) {
      this.opts.store.append(
        created.map((item) => ({
          type: "inbox.created",
          sessionId: item.sessionId,
          payload: { item },
        })),
      );
    }
    // 3. Ended episodes of past months are forgotten once their items are closed (until then a
    // late answer to one is refused as stale), and allowances of past periods are dropped.
    const after = this.settings();
    const clock = this.clock(after);
    const monthStart = periodStart("monthly", clock.today);
    const stillOpen = new Set([...open.keys(), ...created.map((i) => i.id)]);
    const kept = after.episodes
      .filter(
        (e) => e.state !== "cleared" || e.period >= monthStart || stillOpen.has(e.inboxItemId),
      )
      .map((e) => (orphaned.has(e.id) ? { ...e, state: "kept" as const } : e));
    const allowances = clock.allowances;
    if (
      orphaned.size > 0 ||
      kept.length !== after.episodes.length ||
      allowances.length !== after.allowances.length
    ) {
      this.commitState({ ...after, episodes: kept, allowances: [...allowances] });
    }
    this.syncHeldSummaries();
    if (release) this.releaseHook?.onReleaseDue();
    return created;
  }

  /**
   * Update `InboxItem.budget.held` in place on open `budget_stop` items whenever held work
   * changes (§8, F10b). Only touches items whose held summary changed.
   */
  syncHeldSummaries(): void {
    if (!this.enforced() || !this.releaseHook) return;
    const heldMap = this.releaseHook.heldByBudget();
    const open = this.openStopItems();
    if (open.size === 0) return;
    const now = new Date(this.now()).toISOString();
    const updates: Array<{
      type: "inbox.updated";
      sessionId: string | null;
      payload: { item: InboxItem };
    }> = [];
    for (const item of open.values()) {
      const ref = item.budget;
      if (!ref) continue;
      const entry = heldMap.get(ref.budgetId);
      const counts = ref.sessionId
        ? (entry?.bySession.get(ref.sessionId) ?? ZERO_BUDGET_HELD)
        : (entry?.total ?? ZERO_BUDGET_HELD);
      const prev = ref.held ?? ZERO_BUDGET_HELD;
      if (
        prev.starts === counts.starts &&
        prev.messages === counts.messages &&
        prev.compactions === counts.compactions &&
        prev.videos === counts.videos
      ) {
        continue;
      }
      updates.push({
        type: "inbox.updated",
        sessionId: item.sessionId,
        payload: {
          item: {
            ...item,
            budget: { ...ref, held: counts },
            updatedAt: now,
          },
        },
      });
    }
    if (updates.length > 0) this.opts.store.append(updates);
  }

  /** The Inbox item asking about a stop episode. */
  private stopItem(
    e: BudgetStopEpisode,
    stop: Stopping,
    names: BudgetNames,
    now: string,
  ): InboxItem {
    const b = stop.status.budget;
    const period = b.period === "daily" ? "Daily" : "Monthly";
    const usd = (n: number) => `$${n.toFixed(2)}`;
    const scopeLabel = budgetScopeLabel(b, names);
    const heldEntry = this.enforced() ? this.releaseHook?.heldByBudget().get(b.id) : undefined;
    const held = e.sessionId ? heldEntry?.bySession.get(e.sessionId) : heldEntry?.total;
    return {
      id: e.inboxItemId,
      kind: "budget_stop",
      status: "open",
      priority: "high",
      notify: "needs_you",
      title: `${period} budget reached: ${scopeLabel} spent ${usd(stop.spentUsd)} of ${usd(b.limitUsd)}`,
      body: "Its limit is reached. Raise the limit, allow the rest of this period, or keep it stopped until the next period.",
      projectId: b.projectId,
      sessionId: e.sessionId,
      threadId: null,
      itemId: null,
      requestId: null,
      issue: null,
      pr: null,
      automationRunId: null,
      budget: {
        budgetId: b.id,
        episodeId: e.id,
        period: e.period,
        timezone: e.timezone,
        sessionId: e.sessionId,
        spentUsd: stop.spentUsd,
        limitUsd: b.limitUsd,
        scopeLabel: `${period} · ${scopeLabel}`,
        ...(held ? { held } : {}),
      },
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
      resolution: null,
    };
  }

  /**
   * Write the server's own state (episodes, allowances), one revision on, only if the file is
   * still what this pass read: edited meanwhile, nothing is written and the pass runs again on the
   * next tick, from the edit.
   */
  private commitState(next: UsageSettings): boolean {
    if (this.peekFile() !== this.fileStamp) {
      this.scheduleStops();
      return false;
    }
    this.writeSettings(
      UsageSettings.parse({ ...next, revision: nextRevision(this.settings().revision) }),
    );
    return true;
  }

  /**
   * The settings file's content as `fileStamp` records it, without changing anything (a broken
   * file is left for the next reload to keep a copy of and reset); null if it can't be read.
   */
  private peekFile(): string | null {
    const file = this.opts.settingsFile;
    if (!existsSync(file)) return JSON.stringify(UsageSettings.parse({}));
    try {
      const parsed = UsageSettings.safeParse(JSON.parse(readFileSync(file, "utf8")));
      return parsed.success ? JSON.stringify(parsed.data) : null;
    } catch {
      return null;
    }
  }

  /** Open `budget_stop` items, by id. */
  private openStopItems(): Map<string, InboxItem> {
    const rows = this.opts.db
      .select()
      .from(inboxItems)
      .where(and(eq(inboxItems.kind, "budget_stop"), eq(inboxItems.status, "open")))
      .all();
    return new Map(rows.map((row) => [row.id, rowToInbox(row)]));
  }

  /** Inbox items by id, in one query per chunk. */
  private findItems(ids: readonly string[]): Map<string, InboxItem> {
    const out = new Map<string, InboxItem>();
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += SESSION_CHUNK) {
      const chunk = unique.slice(i, i + SESSION_CHUNK);
      for (const row of this.opts.db
        .select()
        .from(inboxItems)
        .where(inArray(inboxItems.id, chunk))
        .all()) {
        out.set(row.id, rowToInbox(row));
      }
    }
    return out;
  }

  private findItem(id: string): InboxItem | undefined {
    const row = this.opts.db.select().from(inboxItems).where(eq(inboxItems.id, id)).get();
    return row ? rowToInbox(row) : undefined;
  }

  private closeItem(
    item: InboxItem,
    resolution: JsonValue,
    status: "resolved" | "dismissed" = "resolved",
  ): InboxItem {
    const now = new Date(this.now()).toISOString();
    const next: InboxItem = { ...item, status, resolution, resolvedAt: now, updatedAt: now };
    this.opts.store.append([
      { type: "inbox.updated", sessionId: item.sessionId, payload: { item: next } },
    ]);
    return next;
  }

  // ---------------------------------------------------------------- internals

  private clock(settings: UsageSettings): BudgetClock {
    const today = this.today();
    const timezone = this.timezone();
    return {
      today,
      timezone,
      allowances: liveAllowances(settings.allowances, settings.budgets, today, timezone),
      enforced: this.enforced(),
    };
  }

  private monthRows(clock: BudgetClock, settings: UsageSettings): Iterable<PricedRow> {
    return this.spend.current(clock.today, clock.timezone, JSON.stringify(settings.prices));
  }

  private budgetStatuses(): BudgetStatus[] {
    const settings = this.settings();
    if (settings.budgets.length === 0) return [];
    const clock = this.clock(settings);
    const rows = [...this.monthRows(clock, settings)];
    const heldMap = this.enforced() ? this.releaseHook?.heldByBudget() : undefined;
    return settings.budgets.map((b) => {
      const evaluated = evaluateBudget(b, rows, clock);
      const status =
        b.currency === "INR"
          ? {
              ...evaluated,
              spentInr: Math.round(evaluated.spentUsd * settings.inrPerUsd * 100) / 100,
            }
          : evaluated;
      const entry = heldMap?.get(b.id);
      if (!entry) return status;
      return {
        ...status,
        held: entry.total,
        runs: status.runs.map((r) => {
          const runHeld = entry.bySession.get(r.sessionId);
          return runHeld ? { ...r, held: runHeld } : r;
        }),
      };
    });
  }

  /** Project and connection names budgets are described with. */
  private budgetNames(): BudgetNames {
    const db = this.opts.db;
    const projectNames = new Map(
      db
        .select({ id: projects.id, name: projects.name })
        .from(projects)
        .all()
        .map((p) => [p.id, p.name]),
    );
    const connectionNames = new Map(
      db
        .select({ id: connections.id, name: connections.name })
        .from(connections)
        .all()
        .map((c) => [c.id, c.name]),
    );
    return {
      project: (id) => projectNames.get(id) ?? "Project",
      connection: (key) =>
        key.startsWith("connection:")
          ? (connectionNames.get(key.slice("connection:".length)) ??
            this.videoConnectionName(key.slice("connection:".length)) ??
            "Removed connection")
          : `${SIGN_IN_NAMES[key.slice("sign-in:".length)] ?? key.slice("sign-in:".length)} sign-in`,
    };
  }

  private videoConnectionName(id: string): string | undefined {
    const image = /^image-(.+)$/.exec(id)?.[1];
    if (image) return `Images (${image})`;
    return this.opts.videoConnections?.().find((engine) => `video-${engine.id}` === id)?.label;
  }

  /** One priced ledger turn. */
  private row(sessionId: string, turnId: string): PricedRow | undefined {
    const raw = this.opts.db
      .select()
      .from(usageLedger)
      .where(and(eq(usageLedger.sessionId, sessionId), eq(usageLedger.turnId, turnId)))
      .get();
    if (!raw) return undefined;
    return priceRows([toLedgerRow(raw)], this.settings().prices, this.timezone())[0];
  }

  private raise(specs: AlertSpec[]): InboxItem[] {
    if (specs.length === 0) return [];
    const existing = new Set(
      this.opts.db
        .select({ id: inboxItems.id })
        .from(inboxItems)
        .where(
          inArray(
            inboxItems.id,
            specs.map((s) => s.id),
          ),
        )
        .all()
        .map((r) => r.id),
    );
    const now = new Date(this.now()).toISOString();
    const items: InboxItem[] = specs
      .filter((s) => !existing.has(s.id))
      .map((s) => ({
        id: s.id,
        kind: "message",
        status: "open",
        priority: s.priority,
        // A budget alert: the user decides whether to keep spending.
        notify: "needs_you",
        title: s.title,
        body: s.body,
        projectId: s.projectId,
        sessionId: null,
        threadId: null,
        itemId: null,
        requestId: null,
        issue: null,
        pr: null,
        automationRunId: null,
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
        resolution: null,
      }));
    if (items.length > 0) {
      this.opts.store.append(
        items.map((item) => ({ type: "inbox.created", sessionId: null, payload: { item } })),
      );
    }
    return items;
  }

  private scheduleAlerts(): void {
    if (this.alertTimer) return;
    this.alertTimer = setTimeout(() => {
      this.alertTimer = undefined;
      this.checkAlerts().catch((error: unknown) =>
        this.opts.log?.(`usage: alert check failed: ${String(error)}`),
      );
    }, this.opts.alertDelayMs ?? 1500);
    this.alertTimer.unref?.();
  }

  /** Priced ledger rows whose local day may fall between `from` and `to`. */
  private rows(from: string, to: string): PricedRow[] {
    const { start, end } = utcWindow(from, to);
    const raw = this.opts.db
      .select()
      .from(usageLedger)
      .where(and(gte(usageLedger.ts, start), lt(usageLedger.ts, end)))
      .all();
    return priceRows(raw.map(toLedgerRow), this.settings().prices, this.timezone());
  }

  private names(rows: PricedRow[]): ReportNames {
    const db = this.opts.db;
    const projectNames = new Map(
      db
        .select({ id: projects.id, name: projects.name })
        .from(projects)
        .all()
        .map((p) => [p.id, p.name]),
    );
    const automationNames = new Map(
      db
        .select({ id: automations.id, name: automations.name })
        .from(automations)
        .all()
        .map((a) => [a.id, a.name]),
    );
    const connectionNames = new Map(
      db
        .select({ id: connections.id, name: connections.name })
        .from(connections)
        .all()
        .map((c) => [c.id, c.name]),
    );
    const ids = [...new Set(rows.map((r) => r.sessionId))];
    const sessionRows = ids.length
      ? db.select().from(sessions).where(inArray(sessions.id, ids)).all()
      : [];
    const info = new Map(
      sessionRows.map((s) => [s.id, { title: s.title ?? s.purpose, pr: s.pr ?? null }]),
    );
    const merged = new Set(sessionRows.filter((s) => s.pr?.state === "merged").map((s) => s.id));
    // PR state synced from GitHub wins when the session row has not caught up yet.
    const syncedMerged = ids.length
      ? db
          .select({
            sessionId: githubPrs.sessionId,
            number: githubPrs.number,
            url: githubPrs.url,
            title: githubPrs.title,
          })
          .from(githubPrs)
          .where(and(inArray(githubPrs.sessionId, ids), eq(githubPrs.state, "merged")))
          .all()
      : [];
    for (const r of syncedMerged) {
      if (!r.sessionId) continue;
      merged.add(r.sessionId);
      const known = info.get(r.sessionId);
      // Count the PR by its number even when the session never recorded it.
      if (known && !known.pr) {
        known.pr = { number: r.number, url: r.url, state: "merged", title: r.title };
      }
    }
    return {
      project: (id) => projectNames.get(id) ?? null,
      automation: (id) => automationNames.get(id) ?? null,
      session: (id) => info.get(id) ?? null,
      merged: (id) => merged.has(id),
      connection: (id) => connectionNames.get(id) ?? this.videoConnectionName(id) ?? null,
    };
  }

  private async billing(): Promise<Record<string, BillingMode>> {
    try {
      return (await this.opts.billing?.()) ?? {};
    } catch {
      return {};
    }
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }
}

/** Sessions per ledger query of `turnsOf`. */
const SESSION_CHUNK = 500;

/** How often a new day is looked for, so budget periods turn over without usage (§8, F10b). */
const DAY_CHECK_MS = 60_000;

const SIGN_IN_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  antigravity: "Antigravity CLI",
  fake: "Fake",
};

/**
 * The revision after `revision`. A revision is a safe integer: one set at the largest by hand
 * can't go higher, so writes are refused until it is set lower and the server restarted.
 */
function nextRevision(revision: number): number {
  const next = revision + 1;
  if (!Number.isSafeInteger(next)) {
    throw conflict(
      "Usage settings' revision can't go higher. Set it lower in usage-settings.json and restart Agent Rishi.",
      "revision_exhausted",
    );
  }
  return next;
}

const settingsChanged = () =>
  conflict(
    "Usage settings changed since you opened them. Your changes are kept: look again and save.",
    "settings_changed",
  );

const noBudget = (id: string) => notFound(`No budget ${id}`, "budget_not_found");

const staleAnswer = () =>
  conflict(
    "This stop is over: the budget no longer stops this work, its period ended, or it changed.",
    "stale_answer",
  );

/** A stop the reconciliation found: its budget's status, and the session for a run budget. */
interface Stopping {
  status: BudgetStatus;
  sessionId: string | null;
  spentUsd: number;
}
