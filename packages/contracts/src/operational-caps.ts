import { z } from "zod";

/** Hard per-session operational caps for autonomous agent execution (Decision 3). */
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

export interface ResolvedOperationalCaps {
  maxTurns: number;
  maxToolCalls: number;
  maxRetries: number;
  maxExecutionMs: number;
}

export const BUILDER_PILOT_CAPS: ResolvedOperationalCaps = {
  maxTurns: 40,
  maxToolCalls: 120,
  maxRetries: 3,
  maxExecutionMs: 30 * 60_000,
};

export const REVIEWER_PILOT_CAPS: ResolvedOperationalCaps = {
  maxTurns: 15,
  maxToolCalls: 45,
  maxRetries: 2,
  maxExecutionMs: 15 * 60_000,
};

/** Optional per-role operational cap overrides on `FactoryLimits`. */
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

/** Resolves effective caps for `role`, falling back to Decision 3 pilot defaults. */
export function resolveOperationalCaps(
  role: "builder" | "reviewer",
  configured?: FactoryOperationalCaps | null,
): ResolvedOperationalCaps {
  const defaults = role === "builder" ? BUILDER_PILOT_CAPS : REVIEWER_PILOT_CAPS;
  const override = configured?.[role];
  return {
    maxTurns: override?.maxTurns ?? defaults.maxTurns,
    maxToolCalls: override?.maxToolCalls ?? defaults.maxToolCalls,
    maxRetries: override?.maxRetries ?? defaults.maxRetries,
    maxExecutionMs: override?.maxExecutionMs ?? defaults.maxExecutionMs,
  };
}

/** Checks observed metrics against resolved operational caps and lists each breach. */
export function evaluateOperationalCaps(
  role: "builder" | "reviewer",
  metrics: OperationalCapMetrics,
  configured?: FactoryOperationalCaps | null,
): OperationalCapEvaluation {
  const caps = resolveOperationalCaps(role, configured);
  const breaches: string[] = [];
  if (metrics.turns > caps.maxTurns) {
    breaches.push(`turns ${metrics.turns} > ${caps.maxTurns}`);
  }
  if (metrics.toolCalls > caps.maxToolCalls) {
    breaches.push(`tool calls ${metrics.toolCalls} > ${caps.maxToolCalls}`);
  }
  if (metrics.retries > caps.maxRetries) {
    breaches.push(`retries ${metrics.retries} > ${caps.maxRetries}`);
  }
  if (metrics.elapsedMs > caps.maxExecutionMs) {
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
