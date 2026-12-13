import type { BudgetStopAnswer, BudgetStopEpisode, JsonValue } from "@agent-rishi/contracts";

/**
 * An episode ended (cleared). A kept one without an answer (dismissed before answers were
 * written with episodes, or by hand) keeps that dismissal, so its item is still closed as one.
 */
export function endEpisode(e: BudgetStopEpisode): BudgetStopEpisode {
  if (e.state === "kept" && !e.answer) {
    return { ...e, state: "cleared", answer: { decision: "keep" }, dismissed: true };
  }
  return { ...e, state: "cleared" };
}

/** A stop episode's key: its budget, period, timezone and (run budgets) session. */
export const keyOf = (e: BudgetStopEpisode) =>
  episodeKey(e.budgetId, e.period, e.timezone, e.sessionId);

export function episodeKey(
  budgetId: string,
  period: string,
  timezone: string,
  sessionId: string | null,
): string {
  return [budgetId, period, timezone, sessionId ?? ""].join("\u0000");
}

/** How an answered budget stop is resolved. */
export function answerResolution(answer: BudgetStopAnswer): JsonValue {
  return answer.decision === "raise"
    ? { decision: "raise", limitUsd: answer.limitUsd }
    : { decision: answer.decision };
}

export function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
