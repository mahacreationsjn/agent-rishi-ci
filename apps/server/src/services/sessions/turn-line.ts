import type { Session, SessionRollback, Turn } from "@agent-rishi/contracts";
import { badRequest, conflict, notFound } from "../errors";
import type { SessionRepo } from "./repo";

/**
 * Which of a session's turns belong to one line of its conversation (§9). A rollback takes the
 * turns after an earlier one out of the conversation but leaves them in the transcript, so
 * "the turns so far" is every turn of the session's own thread except those.
 */

type Rolled = Pick<Session, "rollbacks">;

/** The rollbacks that came before `turn` started (all of them without a turn). */
export function rollbacksBefore(
  session: Rolled,
  turn?: Pick<Turn, "startedAt">,
): SessionRollback[] {
  return (session.rollbacks ?? []).filter((r) => !turn || r.at <= turn.startedAt);
}

/**
 * The session's own turns that led to `turn` (it included), oldest first; without one, the turns
 * its conversation holds now. A rolled-back turn has a line too: the conversation it ended.
 */
export function turnLine(
  repo: Pick<SessionRepo, "rootTurnIds">,
  session: Session,
  turn?: Turn,
): string[] {
  const all = repo.rootTurnIds(session);
  const upTo = turn ? all.slice(0, all.indexOf(turn.id) + 1) : all;
  const gone = new Set(rollbacksBefore(session, turn).flatMap((r) => r.turnIds));
  return gone.size === 0 ? upTo : upTo.filter((id) => !gone.has(id));
}

/**
 * How far the session's work has moved on: a count that a turn and a rollback both raise, so the
 * same count means the same conversation and code. 0 before the first turn.
 */
export function movesOf(
  repo: Pick<SessionRepo, "turnCount">,
  session: Pick<Session, "id" | "rollbacks">,
): number {
  return repo.turnCount(session.id) + (session.rollbacks?.length ?? 0);
}

/**
 * The provider conversation that holds `turn` and its fork point. A rollback continues in a
 * copy, whose messages have ids of their own, so a turn from before one is only found in the
 * conversation that rollback left.
 */
export function conversationOf(
  session: Pick<Session, "rollbacks" | "resumeToken">,
  turn: Pick<Turn, "startedAt">,
): string | null {
  const left = (session.rollbacks ?? []).find((r) => turn.startedAt < r.at);
  return left?.resumeToken ?? session.resumeToken;
}

/** A finished turn of a session that a fork, a handoff or a rollback goes by. */
export interface SourceTurn {
  turn: Turn;
  /** Its number among the session's own turns, counted from 1. */
  turnNumber: number;
  /** The conversation ends with it now: nothing ran since, or what did was rolled back. */
  latest: boolean;
}

/**
 * `turnId` as a turn to go by (`doing`: "fork from", "hand off from", "roll back to"): one of the
 * session's own that has ended. Throws `ServiceError`s.
 */
export function sourceTurn(
  repo: SessionRepo,
  session: Session,
  turnId: string,
  doing: string,
): SourceTurn {
  const turn = repo.turn(session.id, turnId);
  if (!turn) throw notFound("The session has no such turn", "turn_not_found");
  if (turn.threadId !== session.rootThreadId) {
    throw badRequest(
      `Only the session's own turns: you can't ${doing} this one`,
      "fork_unsupported",
    );
  }
  if (turn.status === "running") {
    throw conflict(`Wait for the turn to finish before you ${doing} it`, "turn_running");
  }
  return {
    turn,
    turnNumber: repo.rootTurnIds(session).indexOf(turnId) + 1,
    latest: turnLine(repo, session).at(-1) === turnId,
  };
}

/** The checkpoint written when an earlier turn ended, else 409 `no_checkpoint`. */
export function sourceCheckpoint(repo: SessionRepo, session: Session, turnId: string): number {
  return repo.turnCheckpoint(session.id, turnId) ?? missingCheckpoint();
}

/** `index`, once the runner confirms it still has it (`indexes` from its settled list). */
export function confirmedCheckpoint(index: number, indexes: number[]): number {
  return indexes.includes(index) ? index : missingCheckpoint();
}

function missingCheckpoint(): never {
  throw conflict(
    "Agent Rishi has no snapshot of the code at the end of this turn",
    "no_checkpoint",
  );
}
