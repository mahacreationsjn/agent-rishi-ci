import { randomUUID } from "node:crypto";
import type { ProviderInfo, RollbackSessionResponse, Session } from "@agent-rishi/contracts";
import { rolledBackTurns } from "@agent-rishi/contracts";
import { badRequest, conflict, type ServiceError } from "../errors";
import { type RunnerPort, runnerErrorCode, toServiceError } from "../runner-port";
import { withRound } from "./checks";
import { forkPointMissing, forkTurn } from "./fork-turn";
import type { SessionRepo } from "./repo";
import type { ToolKindsSync } from "./tool-kinds-sync";
import { confirmedCheckpoint, turnLine } from "./turn-line";
import { sessionWorkdir } from "./workdir";

/**
 * Rolling a session back (`POST /api/sessions/:id/rollback`, §9): its conversation and its files
 * go back to the end of an earlier turn, in the same session. The provider continues in a copy
 * of the conversation that ends with that turn (`provider.fork` with `upTo`, as "Fork from here"
 * makes one), and the worktree gets that turn's checkpoint. Nothing is thrown away: the turns
 * stay in the transcript, the conversation that was left can still be forked from, and the code
 * as it was is a checkpoint of its own.
 */

const BUSY = new Set(["running", "waiting"]);
const NOT_STARTED = new Set(["created", "queued", "starting"]);
/** Snapshots and restores read the whole worktree; a big one can take a while. */
const GIT_TIMEOUT_MS = 120_000;
const FORK_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 15_000;

/** What else is under way for the session. */
export interface RollbackBusy {
  /** A turn is on its way to the runner. */
  delivering: boolean;
  /** Messages waiting in the session's queue. */
  queued: number;
  /** The project's checks are running after the last turn. */
  checking: boolean;
  /** Another session works in the same folder, with a turn running. */
  shared: boolean;
}

/** Why the session can't be rolled back now, or null when it can. */
export function rollbackRefusal(
  session: Session,
  provider: ProviderInfo | undefined,
  busy: RollbackBusy,
): ServiceError | null {
  if (session.role !== "agent") {
    return badRequest("Only agent sessions can be rolled back", "rollback_unsupported");
  }
  if (session.archivedAt) {
    return conflict("Archived sessions can't be rolled back. Unarchive it first.", "archived");
  }
  if (NOT_STARTED.has(session.status) || !session.resumeToken) {
    return conflict("The session has no conversation to roll back yet", "not_started");
  }
  if (!provider?.capabilities.fork) {
    const name = provider?.displayName ?? session.provider;
    return conflict(`${name} can't go back in a conversation`, "unsupported");
  }
  if (!session.worktreePath) {
    return badRequest(
      "Only sessions with a worktree of their own can be rolled back: this one works in the project's folder",
      "rollback_unsupported",
    );
  }
  if (BUSY.has(session.status) || busy.delivering) {
    return conflict("Wait for the running turn to finish before rolling back", "turn_running");
  }
  if (busy.checking) {
    return conflict(
      "The project's checks are running: roll back once they finish",
      "checks_running",
    );
  }
  if (busy.queued > 0) {
    return conflict(
      "Messages are waiting to be sent: roll back once they have run",
      "turn_running",
    );
  }
  if (busy.shared) {
    return conflict("Another session is working in this session's folder", "folder_busy");
  }
  return null;
}

export interface RollbackContext {
  repo: SessionRepo;
  runner: RunnerPort;
  /** Runs the copy under the owner's tool kinds (§7). */
  toolKinds?: Pick<ToolKindsSync, "run">;
  /** The provider process is gone: its tokens go too. */
  stopped: () => void;
}

/**
 * Take the session back to the end of `turnId`. The copy of the conversation is made first, while
 * nothing has changed yet, so every refusal leaves the session as it was. Then its process is
 * closed, the code is saved and restored, and the session moves to the copy. If the files can't
 * be restored they are put back, and the session keeps its conversation. The caller holds the
 * session's claim, so no turn starts meanwhile. Throws `ServiceError`s.
 */
export async function rollBack(
  ctx: RollbackContext,
  session: Session,
  turnId: string,
): Promise<RollbackSessionResponse> {
  const { repo, runner } = ctx;
  const { id } = session;
  const line = turnLine(repo, session);
  if (rolledBackTurns(session).has(turnId)) {
    throw conflict(
      "This turn was rolled back: fork from it to continue from there",
      "turn_rolled_back",
    );
  }
  const at = forkTurn(repo, session, turnId);
  if (at.latest) throw conflict("The conversation already ends with this turn", "already_there");
  const turnIds = line.slice(line.indexOf(turnId) + 1);
  const cwd = sessionWorkdir(session);
  const ask = <T>(run: Promise<T>) =>
    run.catch((error: unknown) => {
      throw toServiceError(error);
    });

  const { checkpoints } = await ask(
    runner.request({ name: "checkpoint.list", cwd, sessionId: id, settled: true }, GIT_TIMEOUT_MS),
  );
  const indexes = checkpoints.map((c) => c.index);
  const checkpoint = confirmedCheckpoint(at.checkpoint, indexes);
  const copy = (toolKindsDigest: string | undefined) =>
    runner.request(
      {
        name: "provider.fork",
        operationId: randomUUID(),
        providerId: session.provider,
        resumeToken: at.resumeToken,
        cwd,
        upTo: at.upTo,
        ...(toolKindsDigest ? { toolKindsDigest } : {}),
      },
      FORK_TIMEOUT_MS,
    );
  const { resumeToken } = await (ctx.toolKinds
    ? ctx.toolKinds.run(runner, copy)
    : copy(undefined)
  ).catch((error: unknown) => {
    throw forkPointMissing(error) ?? toServiceError(error);
  });

  await closeProcess(ctx, id);
  // The code as it is now, edits made since the last turn included.
  const before = Math.max(-1, ...indexes) + 1;
  const snapshot = (index: number) =>
    ask(runner.request({ name: "git.checkpoint", sessionId: id, cwd, index }, GIT_TIMEOUT_MS));
  // The commits as recorded, not as the repository's refs say now: an agent can move those.
  const restore = (index: number, commit: string | undefined) =>
    ask(
      runner.request(
        { name: "checkpoint.restoreFiles", sessionId: id, cwd, index, commit },
        GIT_TIMEOUT_MS,
      ),
    );
  const saved = await snapshot(before);
  let files: number;
  try {
    const result = await restore(
      checkpoint,
      repo.recordedCheckpoint({ sessionId: id, index: checkpoint }).commit,
    );
    files = result.restored.length + result.deleted.length;
    // The latest checkpoint is the session's code again: forks, handoffs and diffs go by it.
    await snapshot(before + 1);
  } catch (error) {
    await restore(before, saved.commit).catch(() => undefined);
    throw error;
  }

  const now = new Date().toISOString();
  const turn = repo.turn(id, turnId);
  repo.update(id, (s) => ({
    ...s,
    status: "idle",
    endedAt: null,
    resumeToken,
    progress: null,
    // A result reported after that turn is about work that is gone.
    result: (s.result?.at ?? "") > (turn?.completedAt ?? "") ? null : s.result,
    ...(s.checks ? { checks: withRound(s.checks, 0) } : {}),
    rollbacks: [
      ...(s.rollbacks ?? []),
      {
        at: now,
        turnId,
        turnNumber: at.turnNumber,
        turnIds,
        resumeToken: session.resumeToken as string,
        checkpoint: before,
      },
    ],
  }));
  return { turnNumber: at.turnNumber, turns: turnIds.length, files };
}

/** Close the provider's process, so the next message opens the copy; it may not be running. */
async function closeProcess(ctx: RollbackContext, sessionId: string): Promise<void> {
  try {
    await ctx.runner.request({ name: "session.stop", sessionId, resumable: true }, STOP_TIMEOUT_MS);
  } catch (error) {
    if (runnerErrorCode(error) !== "unknown_session") throw toServiceError(error);
  }
  ctx.stopped();
}
