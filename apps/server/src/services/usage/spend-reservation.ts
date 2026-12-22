import type { BudgetTarget, ModelPrice, UsageBudget } from "@agent-rishi/contracts";
import { budgetMatches } from "./budgets";
import { findPrice } from "./prices";

const CONSERVATIVE_INPUT_TOKENS = 8_000;
const CONSERVATIVE_OUTPUT_TOKENS = 2_000;
const DEFAULT_RESERVATION_TTL_MS = 30 * 60_000;

export interface SpendReservation {
  key: string;
  target: BudgetTarget;
  amountUsd: number;
  expiresAt: number;
}

/**
 * Computes a conservative single-turn USD spend estimate for pre-dispatch reservation from the
 * resolved `ModelPrice` (returns `0` when provider/model is unpriced or unset; `failClosedUnpriced`
 * handles unpriced holds separately).
 */
export function estimateTurnCostUsd(
  target: Pick<BudgetTarget, "provider" | "model">,
  prices: readonly ModelPrice[],
): number {
  if (!target.provider || !target.model) return 0;
  const price = findPrice(target.provider, target.model, [...prices]);
  if (!price) return 0;
  const usd =
    (CONSERVATIVE_INPUT_TOKENS * price.inputPerMTok +
      CONSERVATIVE_OUTPUT_TOKENS * price.outputPerMTok) /
    1_000_000;
  return Math.round(usd * 1e6) / 1e6;
}

/** Spend that is under way but not in the usage ledger yet, such as a video being made. */
export type PendingSpend = Pick<SpendReservation, "target" | "amountUsd">;

/** In-memory ledger of active pre-dispatch spend reservations, bounded by TTL. */
export class SpendReservationLedger {
  private readonly entries = new Map<string, SpendReservation>();

  constructor(
    private readonly ttlMs = DEFAULT_RESERVATION_TTL_MS,
    /** Pending spend that others keep. */
    private readonly pending: () => Iterable<PendingSpend> = () => [],
  ) {}

  reserve(key: string, target: BudgetTarget, amountUsd: number, nowMs = Date.now()): void {
    this.prune(nowMs);
    if (!Number.isFinite(amountUsd) || amountUsd <= 0) return;
    this.entries.set(key, { key, target, amountUsd, expiresAt: nowMs + this.ttlMs });
  }

  release(key: string): void {
    this.entries.delete(key);
  }

  releaseSession(sessionId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.target.sessionId === sessionId) this.entries.delete(key);
    }
  }

  reservedFor(budget: UsageBudget, target: BudgetTarget, nowMs = Date.now()): number {
    this.prune(nowMs);
    let sum = 0;
    for (const entry of [...this.entries.values(), ...this.pending()]) {
      if (!budgetMatches(budget, entry.target)) continue;
      if (budget.perRun && entry.target.sessionId !== target.sessionId) continue;
      sum += entry.amountUsd;
    }
    return Math.round(sum * 1e6) / 1e6;
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(nowMs: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) this.entries.delete(key);
    }
  }
}
