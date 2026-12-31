import { z } from "zod";
import { Id, ProviderId, Timestamp } from "./common";

/**
 * A queued factory message drained from the old builder session when switching providers at a
 * usage limit, carried into the replacement session's brief so nothing queued is lost.
 */
export const FactoryQueuedSwitchMessage = z.object({
  text: z.string(),
  intent: z.string().optional(),
});
export type FactoryQueuedSwitchMessage = z.infer<typeof FactoryQueuedSwitchMessage>;

/**
 * Typed record of an in-progress factory builder provider switch at a usage limit.
 * Stored on `FactoryItem.pendingSwitch` (never in `nudges`, which accepts only ISO timestamps).
 * Persisted before stopping the old session and cleared once ownership transfers to the new one,
 * so a server restart mid-switch finishes safely and cleanup never removes the worktree.
 */
export const FactoryPendingSwitch = z.object({
  fromSessionId: Id,
  fromProvider: ProviderId,
  toProvider: ProviderId,
  worktreePath: z.string().min(1),
  branch: z.string().nullable(),
  baseBranch: z.string().nullable(),
  switchNumber: z.int().positive(),
  reason: z.string().min(1),
  startedAt: Timestamp,
  newSessionId: Id.nullable().default(null),
  queued: z.array(FactoryQueuedSwitchMessage).default([]),
});
export type FactoryPendingSwitch = z.infer<typeof FactoryPendingSwitch>;

/**
 * Default tuning fields for automatic provider switching at a usage limit, spread into
 * `FactoryTuning` so `factory-api.ts` stays within its line budget.
 */
export const FACTORY_SWITCH_TUNING_SHAPE = {
  /** Switch an in-progress builder or reviewer to another eligible provider at a usage limit. */
  switchProviderOnLimit: z.boolean().default(true),
  /** Wait this many minutes first; a known reset within this window is waited for (0: switch at once). */
  switchProviderWaitMin: z.int().nonnegative().default(30),
};
