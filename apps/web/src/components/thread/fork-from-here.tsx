import type { Session } from "@agent-rishi/contracts";
import { GitFork } from "lucide-react";
import { useSession } from "@/lib/queries";
import { useForkSession } from "@/lib/session-actions";
import type { TimelineRow } from "@/lib/transcript/timeline";
import { RollBackToHere } from "./roll-back";
import { TurnAction } from "./turn-action";

type TurnEnd = Extract<TimelineRow, { type: "turn-end" }>;

/**
 * Whether a finished turn can be forked from (§9): a turn of the session's own thread that is
 * its latest (the whole conversation) or recorded where its conversation ended (`forkPoint`).
 */
export const forkableTurn = (session: Session, row: TurnEnd) =>
  row.turn.threadId === session.rootThreadId &&
  row.turn.status !== "running" &&
  (row.latest || Boolean(row.turn.forkPoint));

/**
 * What a finished turn of the session's own thread can be used for, on its footer: "Roll back to
 * here" (an earlier turn the conversation still holds) and "Fork from here". Shown on hover; on
 * touch screens always, in line after the turn's summary rather than over it.
 */
export function TurnActions({ sessionId, row }: { sessionId: string; row: TurnEnd }) {
  const session = useSession(sessionId);
  if (!session || !forkableTurn(session, row)) return null;
  return (
    <div className="absolute right-0 flex items-center gap-3 bg-background pl-2 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 touch:static touch:pl-0 touch:opacity-100">
      {!row.latest && !row.rolledBack && <RollBackToHere session={session} turnId={row.turn.id} />}
      <ForkFromHere session={session} row={row} />
    </div>
  );
}

/**
 * "Fork from here": a new session whose conversation ends with this turn and whose code is this
 * turn's checkpoint. An earlier turn can be forked while a later one runs. Never shown in a
 * project whose folder isn't a git repository, where no fork can be made: the ⋯ menu's Fork
 * session says why.
 */
function ForkFromHere({ session, row }: { session: Session; row: TurnEnd }) {
  const fork = useForkSession(session, { earlier: !row.latest });
  if (!fork.canFork || fork.notARepo) return null;
  return (
    <TurnAction
      icon={GitFork}
      label="Fork from here"
      hint="A new session with the conversation and the code as they were after this turn"
      blocked={fork.blocked}
      onPress={() => fork.fork(row.turn.id)}
      // Already forking: its "Forking the session…" toast says so.
      blockedKey={fork.pending ? null : `fork-blocked:${session.id}`}
    />
  );
}
