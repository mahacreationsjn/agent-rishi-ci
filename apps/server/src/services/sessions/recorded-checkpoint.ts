import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { checkpoints } from "../../db/schema";

/**
 * A session's checkpoint as recorded when it was made. Its ref is in the repository, where an
 * agent can move it, so the runner is told the commit and refuses a ref that is somewhere else.
 */
export interface RecordedCheckpoint {
  sessionId: string;
  index: number;
  commit?: string;
}

export function recordedCheckpoint(
  db: Db,
  { sessionId, index }: { sessionId: string; index: number },
): RecordedCheckpoint {
  const row = db
    .select({ commit: checkpoints.commit })
    .from(checkpoints)
    .where(and(eq(checkpoints.sessionId, sessionId), eq(checkpoints.index, index)))
    .get();
  return { sessionId, index, ...(row ? { commit: row.commit } : {}) };
}

/** The index of the checkpoint written when a turn ended (§9), or null when there is none. */
export function turnCheckpoint(db: Db, sessionId: string, turnId: string): number | null {
  const row = db
    .select({ index: checkpoints.index })
    .from(checkpoints)
    .where(and(eq(checkpoints.sessionId, sessionId), eq(checkpoints.turnId, turnId)))
    .orderBy(desc(checkpoints.index))
    .limit(1)
    .get();
  return row?.index ?? null;
}

/** The checkpoint a new worktree starts from, for `workspace.prepare`; empty for none. */
export function restoreFrom(
  repo: { recordedCheckpoint(at: { sessionId: string; index: number }): RecordedCheckpoint },
  at: { sessionId: string; index: number } | undefined,
): { restoreCheckpoint?: RecordedCheckpoint } {
  return at ? { restoreCheckpoint: repo.recordedCheckpoint(at) } : {};
}
