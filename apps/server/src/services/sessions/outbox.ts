import { randomUUID } from "node:crypto";
import type {
  BudgetHold,
  Continuation,
  NewEvent,
  QueuedMessage,
  QueueItemKind,
  QueueSender,
  UserInput,
} from "@agent-rishi/contracts";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client";
import { events, queuedMessages } from "../../db/schema";
import type { EventStore } from "../../events/store";

/** Why a message left the queue (`message.dequeued`). */
export type DequeueReason = "sent" | "dropped" | "deleted";

type Row = typeof queuedMessages.$inferSelect;

const toMessage = (r: Row): QueuedMessage => ({
  id: r.id,
  sessionId: r.sessionId,
  input: r.input,
  from: r.sender ?? "user",
  createdAt: r.createdAt,
  ...(r.kind ? { kind: r.kind } : {}),
  ...(r.orderKey !== null && r.orderKey !== undefined ? { orderKey: r.orderKey } : {}),
  ...(r.heldBy?.length ? { heldBy: r.heldBy } : {}),
  ...(r.uncertain ? { uncertain: true } : {}),
});

export interface OutboxPushOptions {
  at?: string;
  withEvents?: NewEvent[];
  id?: string;
  kind?: QueueItemKind;
  orderKey?: number;
  heldBy?: BudgetHold[];
  uncertain?: boolean;
}

/**
 * Messages sent while a turn runs, delivered one at a time when the session goes idle.
 * Stored through `message.queued` / `message.dequeued` / `message.edited` events, so the queue
 * survives server restarts and can be rebuilt from the log.
 *
 * Delivery claims the message until acknowledgement. Its durable row stays in place so a
 * restart before the runner result does not discard the message.
 */
export class Outbox {
  /** Last `createdAt` handed out (ms), so timestamps strictly increase. */
  private lastAt = 0;
  private readonly inFlight = new Set<string>();
  private settlement?: (message: QueuedMessage, reason: DequeueReason) => NewEvent[];

  setSettlement(settlement: (message: QueuedMessage, reason: DequeueReason) => NewEvent[]): void {
    this.settlement = settlement;
  }

  claim(message: QueuedMessage): void {
    this.inFlight.add(message.id);
  }

  release(message: QueuedMessage): void {
    this.inFlight.delete(message.id);
  }

  isInFlight(messageId: string): boolean {
    return this.inFlight.has(messageId);
  }

  constructor(
    private readonly db: Db,
    private readonly store: EventStore,
  ) {}

  /**
   * Queue a message (or held compaction). `atOrOpts` puts it in a place taken earlier with
   * `reserve`, or attaches F10b ordering/hold metadata.
   */
  push(
    sessionId: string,
    input: UserInput,
    from: QueueSender = "user",
    atOrOpts?: string | OutboxPushOptions,
  ): QueuedMessage {
    const opts: OutboxPushOptions =
      typeof atOrOpts === "string" ? { at: atOrOpts } : (atOrOpts ?? {});
    const message: QueuedMessage = {
      id: opts.id ?? randomUUID(),
      sessionId,
      input,
      from,
      createdAt: opts.at ?? this.reserve(),
      ...(opts.kind ? { kind: opts.kind } : {}),
      ...(opts.orderKey !== undefined ? { orderKey: opts.orderKey } : {}),
      ...(opts.heldBy?.length ? { heldBy: opts.heldBy } : {}),
      ...(opts.uncertain ? { uncertain: true } : {}),
    };
    this.store.append([
      ...(opts.withEvents ?? []),
      { type: "message.queued", sessionId, payload: { message } },
    ]);
    return message;
  }

  locate(messageId: string): QueuedMessage | undefined {
    const row = this.db.select().from(queuedMessages).where(eq(queuedMessages.id, messageId)).get();
    return row ? toMessage(row) : undefined;
  }

  attachContinuation(message: QueuedMessage, continuation: Continuation): void {
    this.store.append([
      {
        type: "message.updated",
        sessionId: message.sessionId,
        payload: { sessionId: message.sessionId, messageId: message.id, continuation },
      },
    ]);
  }

  /** A runner acknowledgement may have removed the row before an owner was reconciled. */
  wasDelivered(messageId: string): boolean {
    return this.wasDequeued(messageId, "sent");
  }

  wasWithdrawn(messageId: string): boolean {
    return this.wasDequeued(messageId, "deleted") || this.wasDequeued(messageId, "dropped");
  }

  private wasDequeued(messageId: string, reason: DequeueReason): boolean {
    return Boolean(
      this.db
        .select({ seq: events.seq })
        .from(events)
        .where(
          and(
            eq(events.type, "message.dequeued"),
            sql`json_extract(${events.payload}, '$.messageId') = ${messageId}`,
            sql`json_extract(${events.payload}, '$.reason') = ${reason}`,
          ),
        )
        .limit(1)
        .get(),
    );
  }

  /** Update a queued item's budget hold or uncertain state in place (§8, F10b). */
  setHold(
    sessionId: string,
    messageId: string,
    change: { heldBy?: BudgetHold[] | null; uncertain?: boolean },
  ): void {
    const current = this.get(sessionId, messageId);
    if (!current) return;
    const nextHeld =
      change.heldBy === undefined
        ? current.heldBy
        : change.heldBy?.length
          ? change.heldBy
          : undefined;
    const nextUncertain =
      change.uncertain === undefined ? current.uncertain : change.uncertain || undefined;
    if (
      JSON.stringify(nextHeld ?? null) === JSON.stringify(current.heldBy ?? null) &&
      Boolean(nextUncertain) === Boolean(current.uncertain)
    ) {
      return;
    }
    this.store.append([
      {
        type: "message.updated",
        sessionId,
        payload: {
          sessionId,
          messageId,
          ...(change.heldBy !== undefined ? { heldBy: nextHeld ?? null } : {}),
          ...(change.uncertain !== undefined ? { uncertain: Boolean(change.uncertain) } : {}),
        },
      },
    ]);
  }

  /**
   * A place in the queue, for a message sent straight to the session: if that delivery falls
   * back to the queue, `push(…, at)` keeps the order the messages arrived in.
   */
  reserve(): string {
    // `createdAt` orders the queue, so two messages in the same millisecond still get distinct
    // times, and a message put back by `restore` returns to exactly its place.
    this.lastAt = Math.max(Date.now(), this.lastAt + 1);
    return new Date(this.lastAt).toISOString();
  }

  /** A session's queued operations, next to be delivered first. */
  list(sessionId: string): QueuedMessage[] {
    return this.db
      .select()
      .from(queuedMessages)
      .where(eq(queuedMessages.sessionId, sessionId))
      .orderBy(
        asc(sql`coalesce(${queuedMessages.orderKey}, 2147483647)`),
        asc(queuedMessages.createdAt),
        asc(sql`rowid`),
      )
      .all()
      .map(toMessage);
  }

  /** Every queued operation across every session in the database, oldest first (§8, F10b). */
  listAll(): QueuedMessage[] {
    return this.db
      .select()
      .from(queuedMessages)
      .orderBy(
        asc(sql`coalesce(${queuedMessages.orderKey}, 2147483647)`),
        asc(queuedMessages.createdAt),
        asc(sql`rowid`),
      )
      .all()
      .map(toMessage);
  }

  /** Oldest queued message of a session, if any. */
  peek(sessionId: string): QueuedMessage | undefined {
    return this.list(sessionId)[0];
  }

  get(sessionId: string, messageId: string): QueuedMessage | undefined {
    const row = this.db
      .select()
      .from(queuedMessages)
      .where(and(eq(queuedMessages.sessionId, sessionId), eq(queuedMessages.id, messageId)))
      .get();
    return row ? toMessage(row) : undefined;
  }

  count(sessionId: string): number {
    return this.db
      .select({ id: queuedMessages.id })
      .from(queuedMessages)
      .where(eq(queuedMessages.sessionId, sessionId))
      .all().length;
  }

  /** Session ids with at least one queued message. */
  sessionsWithMessages(): string[] {
    const rows = this.db
      .selectDistinct({ id: queuedMessages.sessionId })
      .from(queuedMessages)
      .all();
    return rows.map((r) => r.id);
  }

  /** Replace a queued message's text; its attachments stay. */
  edit(message: QueuedMessage, text: string): QueuedMessage {
    this.store.append([
      {
        type: "message.edited",
        sessionId: message.sessionId,
        payload: {
          sessionId: message.sessionId,
          messageId: message.id,
          text,
          at: new Date().toISOString(),
        },
      },
    ]);
    return { ...message, input: { ...message.input, text } };
  }

  remove(message: QueuedMessage, reason: DequeueReason): void {
    this.store.append([
      {
        type: "message.dequeued",
        sessionId: message.sessionId,
        payload: { sessionId: message.sessionId, messageId: message.id, reason },
      },
      ...(this.settlement?.(message, reason) ?? []),
    ]);
  }

  /** Move a role's messages atomically, with any replay ahead of them. */
  moveRoleQueue(
    from: string,
    to: string,
    nextOrder: () => number | undefined,
    first?: QueuedMessage,
  ): void {
    const messages = this.list(from).filter((entry) => !this.isInFlight(entry.id));
    if (first && (this.locate(first.id) || this.wasDelivered(first.id))) first = undefined;
    if (!first && messages.length === 0) return;
    const moving = first ? [first, ...messages] : messages;
    this.store.append([
      ...messages.map((message) => ({
        type: "message.dequeued" as const,
        sessionId: from,
        payload: { sessionId: from, messageId: message.id, reason: "dropped" as const },
      })),
      ...moving.map((message) => ({
        type: "message.queued" as const,
        sessionId: to,
        payload: { message: { ...message, sessionId: to, orderKey: nextOrder() } },
      })),
    ]);
  }

  /** Put a message taken out for delivery back in its place (the delivery failed). */
  restore(message: QueuedMessage): void {
    this.store.append([
      { type: "message.queued", sessionId: message.sessionId, payload: { message } },
    ]);
  }

  /** Drop every queued message of a session (interrupt, stop). Returns what was dropped. */
  clear(sessionId: string): QueuedMessage[] {
    const dropped = this.list(sessionId).filter((message) => !this.isInFlight(message.id));
    if (dropped.length === 0) return [];
    this.store.append(
      dropped.flatMap((message): NewEvent[] => [
        {
          type: "message.dequeued",
          sessionId,
          payload: { sessionId, messageId: message.id, reason: "dropped" },
        },
        ...(this.settlement?.(message, "dropped") ?? []),
      ]),
    );
    return dropped;
  }

  /** Why a message is no longer queued, from the log; `undefined` if it never was. */
  dequeuedReason(sessionId: string, messageId: string): DequeueReason | undefined {
    const row = this.db
      .select({ payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.sessionId, sessionId),
          eq(events.type, "message.dequeued"),
          sql`json_extract(${events.payload}, '$.messageId') = ${messageId}`,
        ),
      )
      .orderBy(desc(events.seq))
      .limit(1)
      .get();
    return (row?.payload as { reason?: DequeueReason } | undefined)?.reason;
  }
}
