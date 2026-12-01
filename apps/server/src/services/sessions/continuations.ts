import { createHash } from "node:crypto";
import {
  agentEventToNewEvent,
  CHECK_RUN_NOTICE,
  CheckRunData,
  type CheckRunOutcome,
  checkRunItemId,
  inboxAttempts,
  type NewEvent,
  type QueuedMessage,
} from "@agent-rishi/contracts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { items } from "../../db/schema";
import type { InboxService } from "../inbox-service";
import { cardMessage } from "./checks";
import type { DequeueReason } from "./outbox";

/** The same turn, Inbox item or question always refers to the same runner operation. */
export function continuationId(sessionId: string, kind: string, key: string): string {
  const hex = createHash("sha256")
    .update(JSON.stringify([sessionId, kind, key]))
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function checkCardEvent(
  sessionId: string,
  threadId: string,
  turnId: string,
  data: CheckRunData,
  outcome?: CheckRunOutcome,
): NewEvent {
  return agentEventToNewEvent(sessionId, {
    type: outcome ? "item.completed" : "item.updated",
    threadId,
    turnId,
    item: {
      id: checkRunItemId(turnId),
      kind: "notice",
      status: outcome ? "completed" : "in_progress",
      level: outcome && outcome !== "passed" ? "warning" : "info",
      code: CHECK_RUN_NOTICE,
      message: cardMessage(data, outcome),
      data: { ...data, ...(outcome ? { outcome } : {}) },
    },
  });
}

/** Persist the owner's outcome atomically with queue acknowledgement, including reconciliation. */
export function settleContinuation(
  db: Db,
  inbox: InboxService,
  message: QueuedMessage,
  reason: DequeueReason,
): NewEvent[] {
  const { continuation } = message.input;
  if (!continuation) return [];
  if (continuation.kind === "retry" && reason === "sent") {
    const item = continuation.itemId ? inbox.find(continuation.itemId) : undefined;
    return item?.status === "open" &&
      item.kind === "run_failed" &&
      item.sessionId === message.sessionId &&
      inboxAttempts(item) === continuation.itemAttempts
      ? [inbox.closeEvent(item, "resolved", { note: "retry" })]
      : [];
  }
  if (continuation.kind !== "checks") return [];
  const row = db
    .select({ data: items.data })
    .from(items)
    .where(
      and(
        eq(items.sessionId, message.sessionId),
        eq(items.threadId, continuation.threadId),
        eq(items.turnId, continuation.turnId),
        eq(items.id, checkRunItemId(continuation.turnId)),
      ),
    )
    .get();
  const item = row?.data;
  if (item?.kind !== "notice" || item.code !== CHECK_RUN_NOTICE) return [];
  const parsed = CheckRunData.safeParse(item.data);
  if (!parsed.success || parsed.data.outcome !== "held") return [];
  return [
    checkCardEvent(
      message.sessionId,
      continuation.threadId,
      continuation.turnId,
      parsed.data,
      reason === "sent" ? "continuing" : "superseded",
    ),
  ];
}
