import type { MessageSender, Session, Settings, Usage } from "@agent-rishi/contracts";
import type { SessionRepo } from "./repo";
import { turnLine } from "./turn-line";

/**
 * Compacting a nearly full conversation before its next message (§7.1). The agent CLIs compact by
 * themselves only at their own limit, which can fall in the middle of a piece of work. Between two
 * turns nothing is under way, and a conversation nobody writes to again costs nothing: so it is
 * the next message that starts the compaction, and it goes once that is over.
 */

/** How full the context is, as a share of its window, from which it is compacted first. */
export const COMPACT_AT = 0.72;

/** After a compaction, this many turns pass before the next: one that freed nothing can't loop. */
const TURNS_BETWEEN = 3;

/** Whether the provider last reported a context that is nearly full; never without its size. */
export function nearlyFull(usage: Usage | null | undefined): boolean {
  const { contextTokens: used, contextWindow: window } = usage ?? {};
  return used !== undefined && window !== undefined && used >= window * COMPACT_AT;
}

/**
 * Whether the session's conversation should be compacted before the message `from` is sending it.
 * Not for the factory, which compacts the sessions it reuses itself (§10.1), and not while a
 * budget holds the session: the message is held then.
 */
export function compactFirst(
  deps: {
    repo: Pick<SessionRepo, "find" | "rootTurnIds" | "turn">;
    settings: { get: () => Settings };
  },
  session: Session,
  from: MessageSender,
  budgetHolds: () => readonly unknown[],
): boolean {
  if (from === "factory" || !nearlyFull(deps.repo.find(session.id)?.usage)) return false;
  if (!deps.settings.get().sessions.compactWhenFull) return false;
  if (budgetHolds().length > 0) return false;
  const recent = turnLine(deps.repo, session).slice(-TURNS_BETWEEN);
  return !recent.some((turnId) => deps.repo.turn(session.id, turnId)?.kind === "compact");
}
