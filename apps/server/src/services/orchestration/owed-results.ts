import {
  type AgentEventOf,
  NOTICE_BATCH_CODE,
  type Notice,
  NoticeBatchData,
  type RawEventEnvelope,
  type Session,
} from "@agent-rishi/contracts";
import type { SessionRepo } from "../sessions/repo";

/** A project manager's own closing words about finished work, for the orchestrator. */
export interface OwedResult {
  /** The same for a replayed event, so it is passed on once. */
  id: string;
  pm: Session;
  text: string;
}

const AT_WORK = new Set(["queued", "starting", "running", "waiting"]);

/**
 * Results nobody told the orchestrator (§8.2). Work it passed on comes back to it when the agent
 * calls `finish`; when the agent only stops, the project manager is to report. One that ends the
 * turn it was woken in for that without a message to the orchestrator, and with none of that work
 * going on, leaves the user waiting for good: its answer is passed on instead.
 */
export function owedResults(
  events: readonly RawEventEnvelope[],
  deps: {
    repo: Pick<SessionRepo, "find" | "list" | "rootItems" | "turn">;
    /** Notices to the orchestrator. */
    toOrchestrator: () => readonly Notice[];
    finalMessage: (sessionId: string, turnId: string) => string | null;
  },
): OwedResult[] {
  return events.flatMap((e) => {
    if (e.type !== "agent.turn.completed" || !e.sessionId) return [];
    const { threadId, turnId } = e.payload as AgentEventOf<"turn.completed">;
    const pm = deps.repo.find(e.sessionId)?.session;
    if (pm?.role !== "pm" || !pm.projectId || pm.rootThreadId !== threadId) return [];
    const cards = deps.repo.rootItems(pm, ["notice"]).find((i) => i.id === `notices-${turnId}`);
    if (cards?.kind !== "notice" || cards.code !== NOTICE_BATCH_CODE) return [];
    const batch = NoticeBatchData.safeParse(cards.data);
    const owed =
      batch.success &&
      batch.data.notices.some(
        (n) =>
          n.type === "session.finished" &&
          n.data.startedBy.reportTo === "orchestrator" &&
          n.data.outcome === null,
      );
    const since = deps.repo.turn(pm.id, turnId)?.startedAt;
    const text = deps.finalMessage(pm.id, turnId);
    if (!owed || !since || !text) return [];
    const told = deps
      .toOrchestrator()
      .some(
        (n) =>
          n.type === "pm.message" &&
          !n.data.informational &&
          n.data.fromSessionId === pm.id &&
          n.createdAt >= since,
      );
    const goesOn = deps.repo
      .list({ projectId: pm.projectId })
      .some((s) => s.startedBy.reportTo === "orchestrator" && AT_WORK.has(s.status));
    return told || goesOn ? [] : [{ id: `pm.message:result:${turnId}`, pm, text }];
  });
}
