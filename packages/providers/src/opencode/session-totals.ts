import type { OcTokens } from "./protocol";

/** What one or more model calls used, as OpenCode says it. */
export interface CallUse {
  tokens?: OcTokens;
  cost?: number;
}

const NOTHING: CallUse = {
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  cost: 0,
};

/** `a` with `b` added (`sign` 1) or taken off (-1), never below zero. */
function combine(a: CallUse, b: CallUse, sign: 1 | -1): CallUse {
  const of = (x: number | undefined, y: number | undefined) =>
    Math.max(0, (x ?? 0) + sign * (y ?? 0));
  const [s, t] = [a.tokens, b.tokens];
  return {
    tokens: {
      input: of(s?.input, t?.input),
      output: of(s?.output, t?.output),
      reasoning: of(s?.reasoning, t?.reasoning),
      cache: {
        read: of(s?.cache?.read, t?.cache?.read),
        write: of(s?.cache?.write, t?.cache?.write),
      },
    },
    cost: of(a.cost, b.cost),
  };
}

/**
 * Finds the calls no step reports. OpenCode also calls the model to name a conversation, which
 * sends the whole first message again, and to summarize one. Only the session's own running total
 * (`session.usage.updated`, OpenCode 2.4) has those: what it holds beyond the steps is theirs.
 */
export class SessionTotals {
  /** What was counted of each session whose earlier use is known. */
  private readonly counted = new Map<string, CallUse>();
  /** Sessions OpenCode gives totals for. */
  private readonly told = new Set<string>();

  /** A session, with what it had used before anything here is counted; nothing for a new one. */
  begin(session: string, before: CallUse = NOTHING): void {
    this.counted.set(session, before);
  }

  /** What a report adds to what was counted; null when nothing. */
  add(session: string, from: "step" | "compaction" | "total", use: CallUse): CallUse | null {
    const before = this.counted.get(session);
    if (from === "total") {
      this.told.add(session);
      this.counted.set(session, use);
      const more = before && combine(use, before, -1);
      return more && hasUse(more) ? more : null;
    }
    // Its total had each of its calls already.
    if (from === "compaction" && this.told.has(session)) return null;
    if (before) this.counted.set(session, combine(before, use, 1));
    return use;
  }
}

/** Costs are sums of fractions: less than this is rounding. */
const LEAST_USD = 1e-9;

const hasUse = ({ tokens: t, cost = 0 }: CallUse): boolean =>
  cost > LEAST_USD ||
  [t?.input, t?.output, t?.reasoning, t?.cache?.read, t?.cache?.write].some((n) => (n ?? 0) > 0);
