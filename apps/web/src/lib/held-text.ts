import type { BudgetHeldCounts, BudgetHold } from "@agent-rishi/contracts";

function plural(n: number, singular: string): string {
  return `${n} ${n === 1 ? singular : `${singular}s`}`;
}

/** "Holding 2 starts, 1 message" or null when every count is zero. */
export function formatHeldCounts(held: BudgetHeldCounts | undefined): string | null {
  if (!held) return null;
  const parts: string[] = [];
  if (held.starts > 0) parts.push(plural(held.starts, "start"));
  if (held.messages > 0) parts.push(plural(held.messages, "message"));
  if (held.compactions > 0) parts.push(plural(held.compactions, "compaction"));
  if (held.videos) parts.push(plural(held.videos, "video"));
  return parts.length > 0 ? `Holding ${parts.join(", ")}` : null;
}

/** Concise "Held by budget: …" reason text for one or more budget holds. */
export function formatBudgetHolds(holds: readonly BudgetHold[] | undefined): string | null {
  if (!holds?.length) return null;
  const reasons = [...new Set(holds.map((h) => h.reason).filter(Boolean))];
  if (reasons.length === 0) return "Held by budget";
  return reasons.length === 1 && reasons[0]
    ? `Held by budget — ${reasons[0]}`
    : `Held by ${reasons.length} budgets`;
}
