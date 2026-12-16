import { z } from "zod";
import { Id, Timestamp } from "./common";

/**
 * One rollback of a session's conversation (§9): the session went back to the end of an earlier
 * turn. The turns after it stay in the transcript, marked as rolled back; the provider continues
 * from a copy of the conversation that ends with `turnId`.
 */
export const SessionRollback = z.object({
  at: Timestamp,
  /** The turn the session went back to: the last one its conversation still holds. */
  turnId: Id,
  /** Its number among the session's own turns, counted from 1 (rolled-back ones included). */
  turnNumber: z.int().positive(),
  /** The session's own turns this rollback took out, oldest first. */
  turnIds: z.array(Id),
  /**
   * The provider conversation it left, which still holds the turns from before the rollback:
   * forking from one of them copies that conversation.
   */
  resumeToken: z.string(),
  /** The checkpoint of the code as it was just before the rollback; null when none was written. */
  checkpoint: z.int().nonnegative().nullable(),
});
export type SessionRollback = z.infer<typeof SessionRollback>;

/**
 * `POST /api/sessions/:id/rollback`: take an agent session back to the end of `turnId`, a
 * finished turn of its own that is not its latest: the conversation and the files. Commits, the
 * branch and ignored files are left alone. Answers 409 `turn_running`, `fork_point_unavailable`,
 * `fork_point_missing`, `no_checkpoint` or `already_there`, and changes nothing then.
 */
export const RollbackSessionRequest = z.object({ turnId: Id });
export type RollbackSessionRequest = z.infer<typeof RollbackSessionRequest>;

export const RollbackSessionResponse = z.object({
  turnNumber: z.int().positive(),
  /** How many turns were taken out. */
  turns: z.int().positive(),
  /** Files written back or deleted. */
  files: z.int().nonnegative(),
});
export type RollbackSessionResponse = z.infer<typeof RollbackSessionResponse>;

/** The turns a session's rollbacks took out of its conversation. */
export function rolledBackTurns(
  session: { rollbacks?: readonly SessionRollback[] | null } | null | undefined,
): ReadonlySet<string> {
  return new Set((session?.rollbacks ?? []).flatMap((r) => r.turnIds));
}
