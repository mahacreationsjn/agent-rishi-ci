import type { Session, ToolCallItem, Turn } from "@agent-rishi/contracts";
import { and, asc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../../db/client";
import { items, turns } from "../../db/schema";
import { rollbacksBefore } from "./turn-line";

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

/**
 * The `file_edit` tool calls of a session in execution order, subagents' included: those its
 * rollbacks took out are left out, and with `upTo` (a finished turn) so is what came after it.
 */
export function readSessionFileEdits(
  db: Db,
  session: Pick<Session, "id" | "rollbacks">,
  upTo?: Turn,
): FileEditCall[] {
  const sessionId = session.id;
  // A subagent's turns aren't on the rollback's list: what it ran meanwhile goes by its time.
  const gaps = rollbacksBefore(session, upTo).flatMap((r) => {
    const first = r.turnIds[0];
    const from = first
      ? db
          .select({ at: turns.startedAt })
          .from(turns)
          .where(and(eq(turns.sessionId, sessionId), eq(turns.id, first)))
          .get()?.at
      : undefined;
    return from ? [{ from, to: r.at }] : [];
  });
  const end = upTo?.completedAt ?? null;
  const counts = (at: string) =>
    (end === null || at <= end) && !gaps.some((g) => at >= g.from && at <= g.to);
  return db
    .select({ data: items.data, at: items.createdAt })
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
      counts(r.at) && r.data.kind === "tool_call" && r.data.toolKind === "file_edit"
        ? [r.data]
        : [],
    );
}
