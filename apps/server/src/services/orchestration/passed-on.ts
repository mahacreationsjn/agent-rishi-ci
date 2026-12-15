import {
  type Item,
  NOTICE_BATCH_CODE,
  type Notice,
  NoticeBatchData,
  type StartedBy,
} from "@agent-rishi/contracts";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client";
import { items } from "../../db/schema";
import type { SessionRepo } from "../sessions/repo";

/**
 * Whether a PM's turn is about work the orchestrator passed on (§8.2), read from what started
 * it: the orchestrator's message, or, in a turn the user didn't write in, an update or a wake-up
 * of such work. What the PM starts in it reports back to the orchestrator, whether or not the
 * model remembers to say so, so the result reaches whoever asked. Pure.
 */
export function passedOn(turn: readonly Item[]): boolean {
  const senders = turn.flatMap((i) => (i.kind === "user_message" ? [i.input.from] : []));
  if (senders.includes("orchestrator")) return true;
  if (senders.includes("user")) return false;
  return turn.some((i) => {
    if (i.kind !== "notice" || i.code !== NOTICE_BATCH_CODE) return false;
    const batch = NoticeBatchData.safeParse(i.data);
    return batch.success && batch.data.notices.some((n) => reportsTo(n) === "orchestrator");
  });
}

/** Who else hears about the work a notice is about: it names it, or the one who started it does. */
function reportsTo(notice: Notice): StartedBy["reportTo"] {
  if (notice.type === "reminder") return notice.data.reportTo;
  return "startedBy" in notice.data ? notice.data.startedBy.reportTo : undefined;
}

/** {@link passedOn} for a PM session's latest turn: `orchestrator`, or undefined. */
export function reportToOf(
  deps: { db: Db; sessionRepo: Pick<SessionRepo, "find" | "latestRootTurnId"> },
  pmSessionId: string | null,
): StartedBy["reportTo"] {
  const pm = pmSessionId ? deps.sessionRepo.find(pmSessionId)?.session : undefined;
  const turnId = pm?.role === "pm" ? deps.sessionRepo.latestRootTurnId(pm) : null;
  if (!pm || !turnId) return undefined;
  const turn = deps.db
    .select({ data: items.data })
    .from(items)
    .where(
      and(
        eq(items.sessionId, pm.id),
        eq(items.turnId, turnId),
        inArray(items.kind, ["user_message", "notice"]),
      ),
    )
    .all();
  return passedOn(turn.map((row) => row.data)) ? "orchestrator" : undefined;
}
