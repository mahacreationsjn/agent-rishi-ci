import { evaluateOperationalCaps, type FactoryItem, type Project } from "@agent-rishi/contracts";
import type { FactoryContext } from "./context";

/**
 * Evaluates the per-session operational caps the project sets (`maxTurns`, `maxToolCalls`,
 * `maxRetries`, `maxExecutionMs`) across the item's live/latest builder and reviewer sessions.
 * Work counts since the item was last retried (`itemBudgetSince`), like its spend cap. Returns a
 * human-readable breach summary, or `null` within limits and when no cap is set (the default).
 */
export function itemOperationalCapBreach(
  ctx: Pick<FactoryContext, "repo" | "now">,
  project: Pick<Project, "factoryLimits">,
  item: Pick<
    FactoryItem,
    "builderSessionId" | "reviewerSessionId" | "attempts" | "itemBudgetSince"
  >,
): string | null {
  const configured = project.factoryLimits.operationalCaps;
  if (!configured) return null;
  const nowMs = ctx.now().getTime();
  const roles = [
    ["builder", item.builderSessionId],
    ["reviewer", item.reviewerSessionId],
  ] as const;

  for (const [role, sessionId] of roles) {
    if (!sessionId) continue;
    if (!ctx.repo.find(sessionId)) continue;
    const stats = ctx.repo.executionStats(sessionId, nowMs, item.itemBudgetSince);
    const evaluated = evaluateOperationalCaps(
      role,
      {
        turns: stats.turns,
        toolCalls: stats.toolCalls,
        retries: item.attempts,
        elapsedMs: stats.elapsedMs,
      },
      configured,
    );
    if (evaluated.exceeded) return evaluated.summary;
  }
  return null;
}
