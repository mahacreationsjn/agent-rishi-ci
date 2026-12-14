import type { BudgetHold, InboxItem, PlanningRun, TeamRun } from "@agent-rishi/contracts";
import type { SessionRepo } from "../sessions/repo";

/**
 * The Inbox card about the budget that holds a run: the one its held session names, else the
 * only one open. With several open and none named it is null, since answering another budget's
 * card would release the wrong work.
 */
export function budgetCardId(
  openInbox: readonly InboxItem[],
  heldBy: readonly BudgetHold[] | undefined,
): string | null {
  const cards = openInbox.filter(
    (item) =>
      item.kind === "budget_stop" &&
      (!heldBy?.length || heldBy.some((hold) => hold.budgetId === item.budget?.budgetId)),
  );
  return cards.length === 1 ? (cards[0]?.id ?? null) : null;
}

/** The same for a planning or team run, held by what holds its session once it has one. */
export function runBudgetCardId(
  openInbox: readonly InboxItem[],
  repo: Pick<SessionRepo, "find">,
  { active }: PlanningRun | TeamRun,
): string | null {
  const meta = active ? repo.find(active.sessionId)?.startMeta : undefined;
  return budgetCardId(openInbox, meta?.pending?.heldBy);
}
