import type { ToolCallItem } from "@agent-rishi/contracts";
import { and, asc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../../db/client";
import { items, turns } from "../../db/schema";

type FileEditCall = Extract<ToolCallItem, { toolKind: "file_edit" }>;

export interface SessionExecutionStats {
  turns: number;
  toolCalls: number;
  elapsedMs: number;
}

/**
 * Counts turns, tool calls, and active execution duration across turns for `sessionId`; with
 * `since`, only those that started from then on.
 */
export function readSessionExecutionStats(
  db: Db,
  sessionId: string,
  nowMs = Date.now(),
  since: string | null = null,
): SessionExecutionStats {
  const turnRows = db
    .select({ startedAt: turns.startedAt, completedAt: turns.completedAt })
    .from(turns)
    .where(and(eq(turns.sessionId, sessionId), since ? gte(turns.startedAt, since) : undefined))
    .all();

  let elapsedMs = 0;
  for (const row of turnRows) {
    const start = Date.parse(row.startedAt);
    const end = row.completedAt ? Date.parse(row.completedAt) : nowMs;
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      elapsedMs += end - start;
    }
  }

  const toolRow = db
    .select({ n: sql<number>`count(*)` })
    .from(items)
    .where(
      and(
        eq(items.sessionId, sessionId),
        eq(items.kind, "tool_call"),
        since ? gte(items.createdAt, since) : undefined,
      ),
    )
    .get();

  return {
    turns: turnRows.length,
    toolCalls: toolRow?.n ?? 0,
    elapsedMs,
  };
}

/** Reads every `file_edit` tool call of `sessionId` in execution order. */
export function readSessionFileEdits(db: Db, sessionId: string): FileEditCall[] {
  return db
    .select({ data: items.data })
    .from(items)
    .where(
      and(
        eq(items.sessionId, sessionId),
        eq(items.kind, "tool_call"),
        sql`json_extract(${items.data}, '$.toolKind') = 'file_edit'`,
      ),
    )
    .orderBy(asc(items.createdAt), asc(items.position))
    .all()
    .flatMap((r) =>
      r.data.kind === "tool_call" && r.data.toolKind === "file_edit" ? [r.data] : [],
    );
}
