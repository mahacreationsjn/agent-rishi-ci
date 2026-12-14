import { z } from "zod";

/**
 * Optional limits on how long one factory session may work on an item. Each applies only when set:
 * healthy work varies too much for a fixed number, and a spend cap (`FactoryLimits.itemBudget`)
 * already bounds its cost.
 */
export const OperationalCaps = z.object({
  maxTurns: z.int().positive().max(500).optional(),
  maxToolCalls: z.int().positive().max(2_000).optional(),
  maxRetries: z.int().nonnegative().max(20).optional(),
  maxExecutionMs: z
    .int()
    .positive()
    .max(24 * 60 * 60_000)
    .optional(),
});
export type OperationalCaps = z.infer<typeof OperationalCaps>;

/** The per-role operational caps on `FactoryLimits`. */
export const FactoryOperationalCaps = z.object({
  builder: OperationalCaps.optional(),
  reviewer: OperationalCaps.optional(),
});
export type FactoryOperationalCaps = z.infer<typeof FactoryOperationalCaps>;

export interface OperationalCapMetrics {
  turns: number;
  toolCalls: number;
  retries: number;
  elapsedMs: number;
}

export interface OperationalCapEvaluation {
  exceeded: boolean;
  breaches: string[];
  summary: string;
}

/** Checks observed metrics against the caps set for `role` and lists each breach. */
export function evaluateOperationalCaps(
  role: "builder" | "reviewer",
  metrics: OperationalCapMetrics,
  configured?: FactoryOperationalCaps | null,
): OperationalCapEvaluation {
  const caps = configured?.[role] ?? {};
  const breaches: string[] = [];
  if (caps.maxTurns !== undefined && metrics.turns > caps.maxTurns) {
    breaches.push(`turns ${metrics.turns} > ${caps.maxTurns}`);
  }
  if (caps.maxToolCalls !== undefined && metrics.toolCalls > caps.maxToolCalls) {
    breaches.push(`tool calls ${metrics.toolCalls} > ${caps.maxToolCalls}`);
  }
  if (caps.maxRetries !== undefined && metrics.retries > caps.maxRetries) {
    breaches.push(`retries ${metrics.retries} > ${caps.maxRetries}`);
  }
  if (caps.maxExecutionMs !== undefined && metrics.elapsedMs > caps.maxExecutionMs) {
    const mins = Math.round(metrics.elapsedMs / 60_000);
    const limitMins = Math.round(caps.maxExecutionMs / 60_000);
    breaches.push(`execution ${mins}m > ${limitMins}m`);
  }
  return {
    exceeded: breaches.length > 0,
    breaches,
    summary:
      breaches.length > 0
        ? `Operational cap reached (${role}: ${breaches.join(", ")})`
        : "Within operational caps.",
  };
}
