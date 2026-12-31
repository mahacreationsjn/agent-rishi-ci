import type { EventOf, SetupStep } from "@agent-rishi/contracts";
import { and, eq } from "drizzle-orm";
import { checkpoints, queuedMessages, sessions } from "../db/schema";
import type { StoredStartMeta } from "../services/sessions/repo";
import type { Tx } from "./projection-db";

/** Max characters of setup output kept per step (the tail). */
export const SETUP_OUTPUT_LIMIT = 16_000;

type WorkbenchEvent = EventOf<
  | "session.setup"
  | "checkpoint.created"
  | "checkpoint.lost"
  | "message.queued"
  | "message.dequeued"
  | "message.edited"
  | "message.updated"
>;

/** Projections for workbench domain events: setup output, checkpoints, queued messages. */
export function applyWorkbenchProjection(tx: Tx, e: WorkbenchEvent): void {
  switch (e.type) {
    case "session.setup": {
      const row = tx
        .select({ startMeta: sessions.startMeta })
        .from(sessions)
        .where(eq(sessions.id, e.payload.sessionId))
        .get();
      if (!row) return;
      const meta: StoredStartMeta = row.startMeta ?? {
        workspaceMode: "worktree",
        workspaceFallback: null,
        forced: null,
        queuedBehind: [],
      };
      const startMeta = { ...meta, setup: mergeSetupStep(meta.setup ?? [], e.payload.step) };
      tx.update(sessions).set({ startMeta }).where(eq(sessions.id, e.payload.sessionId)).run();
      return;
    }
    case "checkpoint.created": {
      const cp = e.payload.checkpoint;
      const row = {
        sessionId: cp.sessionId,
        index: cp.index,
        ref: cp.ref,
        commit: cp.commit,
        turnId: cp.turnId,
        createdAt: cp.createdAt,
      };
      tx.insert(checkpoints)
        .values(row)
        .onConflictDoUpdate({ target: [checkpoints.sessionId, checkpoints.index], set: row })
        .run();
      return;
    }
    case "checkpoint.lost": {
      const { sessionId, ref, index, reason, at } = e.payload;
      if (index !== undefined) {
        tx.update(checkpoints)
          .set({ lostAt: at, lostReason: reason })
          .where(and(eq(checkpoints.sessionId, sessionId), eq(checkpoints.index, index)))
          .run();
      }
      tx.update(checkpoints)
        .set({ lostAt: at, lostReason: reason })
        .where(eq(checkpoints.ref, ref))
        .run();
      return;
    }
    case "message.queued": {
      const m = e.payload.message;
      tx.insert(queuedMessages)
        .values({
          id: m.id,
          sessionId: m.sessionId,
          input: m.input,
          sender: m.from,
          createdAt: m.createdAt,
          kind: m.kind ?? null,
          orderKey: m.orderKey ?? null,
          heldBy: m.heldBy ?? null,
          uncertain: m.uncertain ?? false,
        })
        .onConflictDoNothing()
        .run();
      return;
    }
    case "message.dequeued":
      tx.delete(queuedMessages)
        .where(
          and(
            eq(queuedMessages.id, e.payload.messageId),
            eq(queuedMessages.sessionId, e.payload.sessionId),
          ),
        )
        .run();
      return;
    case "message.edited": {
      const row = tx
        .select({ input: queuedMessages.input })
        .from(queuedMessages)
        .where(eq(queuedMessages.id, e.payload.messageId))
        .get();
      if (!row) return;
      tx.update(queuedMessages)
        .set({ input: { ...row.input, text: e.payload.text } })
        .where(eq(queuedMessages.id, e.payload.messageId))
        .run();
      return;
    }
    case "message.updated": {
      const patch: Partial<typeof queuedMessages.$inferInsert> = {};
      if (e.payload.heldBy !== undefined) patch.heldBy = e.payload.heldBy;
      if (e.payload.uncertain !== undefined) patch.uncertain = e.payload.uncertain;
      if (e.payload.continuation) {
        const row = tx
          .select({ input: queuedMessages.input })
          .from(queuedMessages)
          .where(eq(queuedMessages.id, e.payload.messageId))
          .get();
        if (row) patch.input = { ...row.input, continuation: e.payload.continuation };
      }
      if (Object.keys(patch).length === 0) return;
      tx.update(queuedMessages)
        .set(patch)
        .where(
          and(
            eq(queuedMessages.id, e.payload.messageId),
            eq(queuedMessages.sessionId, e.payload.sessionId),
          ),
        )
        .run();
      return;
    }
  }
}

/**
 * Fold one setup update into the list: output of a running command accumulates on its step
 * (bounded to the tail); a new command starts a new step.
 */
export function mergeSetupStep(steps: SetupStep[], update: SetupStep): SetupStep[] {
  const step = { ...update, command: update.command.slice(0, SETUP_COMMAND_CHARS) };
  const last = steps.at(-1);
  if (last && last.command === step.command && last.status === "running") {
    const output = tail(`${last.output}${step.output}`);
    return [...steps.slice(0, -1), { ...step, output }];
  }
  // A runner can send any number of steps: the last ones are kept.
  return [...steps, { ...step, output: tail(step.output) }].slice(-SETUP_STEPS_MAX);
}

/** Most setup steps kept on a session, and characters of each one's command. */
export const SETUP_STEPS_MAX = 50;
export const SETUP_COMMAND_CHARS = 2_000;

function tail(text: string): string {
  return text.length > SETUP_OUTPUT_LIMIT ? text.slice(-SETUP_OUTPUT_LIMIT) : text;
}
