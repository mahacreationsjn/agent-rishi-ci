import type { PricedRow } from "./aggregate";
import { periodStart } from "./alerts";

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

function monthEnd(monthStart: string): string {
  const year = Number(monthStart.slice(0, 4));
  const month = Number(monthStart.slice(5, 7));
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

function rowKey(sessionId: string, turnId: string): string {
  return `${sessionId}\u0000${turnId}`;
}
