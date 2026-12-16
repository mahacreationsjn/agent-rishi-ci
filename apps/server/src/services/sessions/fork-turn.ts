import type { Session } from "@agent-rishi/contracts";
import { conflict, type ServiceError } from "../errors";
import { runnerErrorCode } from "../runner-port";
import type { SessionRepo } from "./repo";
import { conversationOf, sourceCheckpoint, sourceTurn } from "./turn-line";

/**
 * Where a fork that names a turn ("Fork from here", §9) starts: through the end of `turnId`,
 * the source's turn number `turnNumber`. An earlier turn is copied up to its fork point
 * (`upTo`) from the conversation that holds it (`resumeToken`: a rollback may have left it), with
 * its own checkpoint (`checkpoint`, from the server's projection); the latest turn is the latest
 * moment, forked as a whole.
 */
export type ForkTurn = { turnId: string; turnNumber: number } & (
  | { latest: true }
  | { latest: false; upTo: string; checkpoint: number; resumeToken: string }
);

/** Runner error code (from the provider): the conversation no longer holds the fork point. */
const FORK_POINT_MISSING = "fork_point_missing";

/**
 * Check that `source` can be forked at `turnId`, before asking the runner anything: a turn of
 * its own root thread that has ended, and (unless it is the latest) one whose end recorded a
 * fork point and a checkpoint. Throws `ServiceError`s.
 */
export function forkTurn(repo: SessionRepo, source: Session, turnId: string): ForkTurn {
  const { turn, turnNumber, latest } = sourceTurn(repo, source, turnId, "fork from");
  if (latest) return { turnId, turnNumber, latest };
  const resumeToken = conversationOf(source, turn);
  if (!turn.forkPoint || !resumeToken) {
    throw conflict(
      "This turn can't be forked from: the provider didn't record where its conversation ended",
      "fork_point_unavailable",
    );
  }
  const checkpoint = sourceCheckpoint(repo, source, turnId);
  return { turnId, turnNumber, latest, upTo: turn.forkPoint, checkpoint, resumeToken };
}

/**
 * A provider that no longer finds the fork point in the conversation (it was replaced or
 * deleted since the turn ended) answers 409 `fork_point_missing`; anything else is left to
 * the usual runner error mapping.
 */
export function forkPointMissing(error: unknown): ServiceError | null {
  if (runnerErrorCode(error) !== FORK_POINT_MISSING) return null;
  const detail = error instanceof Error ? ` (${error.message})` : "";
  return conflict(
    `This turn can't be forked from any more: its conversation changed since it ended${detail}`,
    FORK_POINT_MISSING,
  );
}
