import type { FactoryItem, FactoryItemDecision } from "@agent-rishi/contracts";
import type { FactoryContext } from "./context";

/**
 * Decisions settled for a factory work item: an answer a person or the project manager gave a
 * question in the inbox, and a call recorded with `factory_record_decision`. The next builder's
 * brief carries them as what was decided for this item (`prompts.ts`). Comments on the issue are
 * input data and never copied here.
 */

/** Keep a decision on the item, replacing one with the same inbox id. */
export function upsertItemDecision(
  ctx: FactoryContext,
  itemId: string,
  decision: FactoryItemDecision,
): FactoryItem {
  return ctx.store.updateItem(itemId, (i) => ({
    ...i,
    decisions: [...i.decisions.filter((d) => d.id !== decision.id), decision],
  }));
}

/** The factory item a session works on, if any (its builder, reviewer or earlier attempt). */
export function itemForSession(
  ctx: FactoryContext,
  projectId: string,
  sessionId: string | null,
): FactoryItem | undefined {
  if (!sessionId) return undefined;
  return ctx.store
    .items(projectId)
    .find(
      (i) =>
        i.builderSessionId === sessionId ||
        i.reviewerSessionId === sessionId ||
        i.earlierSessionIds.includes(sessionId) ||
        i.sessionIds.includes(sessionId),
    );
}

interface AnswerResolution {
  answers?: Record<string, string[]>;
  decidedBy?: string;
}

/**
 * Keep the answers people and the project manager gave this item's session questions in the
 * item's decisions, once per inbox item. Never throws: an inbox item that isn't an answered
 * question of this item is skipped.
 */
export function collectInboxDecisions(ctx: FactoryContext, item: FactoryItem): FactoryItem {
  const sessions = new Set(
    [
      item.builderSessionId,
      item.reviewerSessionId,
      ...item.earlierSessionIds,
      ...item.sessionIds,
    ].filter((id): id is string => Boolean(id)),
  );
  if (sessions.size === 0) return item;
  let known = new Set(item.decisions.map((d) => d.id));
  let updated = item;
  let inbox: ReturnType<FactoryContext["inbox"]["list"]>;
  try {
    inbox = ctx.inbox.list({ projectId: item.projectId, status: "resolved" });
  } catch {
    return item;
  }
  for (const entry of inbox) {
    if (entry.kind !== "question" || !entry.sessionId || !sessions.has(entry.sessionId)) continue;
    if (known.has(entry.id)) continue;
    const resolution = entry.resolution as AnswerResolution | null;
    const answers = resolution?.answers;
    if (!answers) continue;
    const answer = Object.values(answers)
      .flat()
      .map((a) => a.trim())
      .filter(Boolean)
      .join("; ");
    if (!answer) continue;
    const question = entry.body ? `${entry.title}\n${entry.body}` : entry.title;
    updated = upsertItemDecision(ctx, item.id, {
      id: entry.id,
      question,
      decision: answer,
      reasoning: null,
      by: resolution.decidedBy === "pm" ? "pm" : "user",
      at: entry.resolvedAt ?? entry.updatedAt,
    });
    known = new Set(updated.decisions.map((d) => d.id));
  }
  return updated;
}
