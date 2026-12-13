import { evaluateOperationalCaps, type FactoryItem, type Project } from "@agent-rishi/contracts";
import type { FactoryContext } from "./context";

/**
 * Evaluates hard per-session operational caps (Decision 3: `maxTurns`, `maxToolCalls`,
 * `maxRetries`, `maxExecutionMs`) across the item's live/latest builder and reviewer sessions.
 * Returns a human-readable breach summary, or `null` when both sessions remain within limits.
 */
export function itemOperationalCapBreach(
  ctx: Pick<FactoryContext, "repo" | "now">,
  project: Pick<Project, "factoryLimits">,
  item: Pick<FactoryItem, "builderSessionId" | "reviewerSessionId" | "attempts">,
): string | null {
  const configured = project.factoryLimits.operationalCaps;
  const nowMs = ctx.now().getTime();
  const roles = [
    ["builder", item.builderSessionId],
    ["reviewer", item.reviewerSessionId],
  ] as const;

  for (const [role, sessionId] of roles) {
    if (!sessionId) continue;
    if (!ctx.repo.find(sessionId)) continue;
    const stats = ctx.repo.executionStats(sessionId, nowMs);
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
