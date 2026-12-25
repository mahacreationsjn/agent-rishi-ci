import type { usageLedger } from "../../db/schema-usage";
import type { LedgerRow } from "./aggregate";

export function toLedgerRow(r: typeof usageLedger.$inferSelect): LedgerRow {
  return {
    sessionId: r.sessionId,
    turnId: r.turnId,
    projectId: r.projectId,
    provider: r.provider,
    connectionId: r.connectionId,
    model: r.model,
    role: r.role,
    source: r.source,
    automationId: r.automationId,
    teamId: r.teamId,
    teamRunId: r.teamRunId,
    teamRoleId: r.teamRoleId,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cacheReadTokens: r.cacheReadTokens,
    cacheWriteTokens: r.cacheWriteTokens,
    reasoningTokens: r.reasoningTokens,
    reportedCostUsd: r.reportedCostUsd,
    ts: r.ts,
  };
}
