import type { BudgetHold, QueuedMessage } from "@agent-rishi/contracts";
import { ServiceError } from "../errors";
import type { RoleFallback } from "./role-fallback";

/**
 * Why a role's session is replaced: its provider setting moved, a person started fresh, its
 * provider hit its usage limit (`limit`), or that limit has reset and the role goes back.
 */
export type ReplaceReason = "moved" | "fresh" | "limit" | "reset";

/** A fallback after a usage limit: the provider that takes over, and the message to send again. */
export interface FallbackPlan {
  provider: string;
  fallback: RoleFallback;
  /** The message of the turn that failed, sent first on the new session. */
  first?: Pick<QueuedMessage, "input" | "from">;
}

/** How a role's session is replaced: why, and where the new one starts when not as settings say. */
export type Replacement = { why: ReplaceReason } & Partial<FallbackPlan>;

export interface PendingRoleReplacement {
  plan: Replacement;
  always: boolean;
  phase?: "retiring";
  heldBy?: BudgetHold[];
  replayId?: string;
}

export class RoleReplacementHold extends ServiceError {
  constructor(readonly holds: BudgetHold[]) {
    super(409, "budget_held", holds[0]?.reason ?? "Held by Usage");
  }
}

export const MOVED: Replacement = { why: "moved" };
