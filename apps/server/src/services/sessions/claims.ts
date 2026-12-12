import type { BudgetHold, BudgetTarget, Session } from "@agent-rishi/contracts";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client";
import { queuedMessages, sessions } from "../../db/schema";

/** Connection key a session or choice uses in budget checks (`connection:<id>` or `sign-in:<cli>`). */
export function sessionConnectionKey(session: Pick<Session, "provider" | "connectionId">): string {
  return session.connectionId
    ? `connection:${session.connectionId}`
    : `sign-in:${session.provider}`;
}

/** The `BudgetTarget` for a session's own work (or a new start before it runs). */
export function sessionBudgetTarget(
  session: Pick<
    Session,
    "id" | "projectId" | "role" | "provider" | "connectionId" | "team" | "model"
  >,
  sessionId: string | null = session.id,
): BudgetTarget {
  return {
    projectId: session.projectId,
    role: session.role,
    connection: sessionConnectionKey(session),
    sessionId,
    provider: session.provider,
    model: session.model ?? null,
    ...(session.team ? { team: session.team } : {}),
  };
}

/**
 * Thrown synchronously right before dispatch when `BudgetGate.check(target)` stops the
 * operation (§8, F10b). Callers undo any side effects and store/keep the held operation.
 */
export class BudgetHoldError extends Error {
  constructor(readonly holds: BudgetHold[]) {
    super(holds[0]?.reason ?? "Held by budget");
    this.name = "BudgetHoldError";
  }
}

/**
 * Thrown right before dispatch when the queued operation or start was withdrawn or cancelled
 * while awaiting preparation (§8, F10b).
 */
export class OperationWithdrawnError extends Error {
  constructor() {
    super("Operation was withdrawn before dispatch");
    this.name = "OperationWithdrawnError";
  }
}

/**
 * Thrown when an in-flight command lost its reply across a runner restart and the journal
 * couldn't tell whether it ran (§8, F10b): kept as uncertain, never automatically re-dispatched.
 */
export class UncertainOperationError extends Error {
  constructor() {
    super("Couldn't tell whether the operation ran");
    this.name = "UncertainOperationError";
  }
}

/**
 * Shared per-session and per-operation dispatch claims (§8, F10b). Every path that dispatches
 * (send, Send now, queue flush, lifecycle hook, release sweep, reconnects) claims here so no
 * operation runs twice or races another on the same session.
 */
export class DispatchClaims {
  private readonly sessions = new Set<string>();
  private readonly operations = new Set<string>();

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  hasOperation(operationId: string): boolean {
    return this.operations.has(operationId);
  }

  /**
   * Synchronously claim `sessionId` (and optionally `operationId`). Returns an idempotent
   * release callback, or `null` when either is already claimed.
   */
  tryClaim(sessionId: string, operationId?: string): (() => void) | null {
    if (this.sessions.has(sessionId)) return null;
    if (operationId && this.operations.has(operationId)) return null;
    this.sessions.add(sessionId);
    if (operationId) this.operations.add(operationId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.sessions.delete(sessionId);
      if (operationId) this.operations.delete(operationId);
    };
  }
}

/**
 * Persisted ordering sequence across starts, queued messages and compactions (§8, F10b). Reads
 * the highest stored `orderKey` from SQLite once on first use, then increments monotonically so
 * every held operation keeps its global order across restarts.
 */
export class OperationOrder {
  private nextValue: number | undefined;

  constructor(private readonly db: Db) {}

  next(): number {
    if (this.nextValue === undefined) {
      let max = 0;
      const q = this.db
        .select({ m: sql<number | null>`max(${queuedMessages.orderKey})` })
        .from(queuedMessages)
        .get();
      if (typeof q?.m === "number" && q.m > max) max = q.m;
      const s = this.db
        .select({ startMeta: sessions.startMeta })
        .from(sessions)
        .where(eq(sessions.status, "queued"))
        .all();
      for (const row of s) {
        const k = row.startMeta?.pending?.orderKey;
        if (typeof k === "number" && k > max) max = k;
      }
      this.nextValue = max + 1;
    }
    const assigned = this.nextValue;
    this.nextValue += 1;
    return assigned;
  }
}
