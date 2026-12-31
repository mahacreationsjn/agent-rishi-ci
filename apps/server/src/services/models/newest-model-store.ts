import { type InboxItem, NEWEST_MODEL_INBOX_PREFIX, type Role } from "@agent-rishi/contracts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { roleModelState } from "../../db/schema";
import {
  formatNewestModelMessage,
  type NewestModelNoticeData,
  type RoleModelStateRow,
} from "./newest-model-eval";

/** Deterministic Inbox item id per `(role, provider, targetKey)`. */
export function newestModelInboxId(role: Role, provider: string, targetKey: string): string {
  return `${NEWEST_MODEL_INBOX_PREFIX}${role}:${provider}:${targetKey}`;
}

/** Persistence helpers over `role_model_state` for `NewestModelService`. */
export class RoleModelStateStore {
  constructor(private readonly db: Db) {}

  get(role: Role, provider: string, targetKey = "local"): RoleModelStateRow | null {
    const row = this.db
      .select()
      .from(roleModelState)
      .where(
        and(
          eq(roleModelState.role, role),
          eq(roleModelState.provider, provider),
          eq(roleModelState.targetKey, targetKey),
        ),
      )
      .get();
    return row ? { ...row, role: row.role as Role } : null;
  }

  save(row: RoleModelStateRow): void {
    this.db
      .insert(roleModelState)
      .values(row)
      .onConflictDoUpdate({
        target: [roleModelState.role, roleModelState.provider, roleModelState.targetKey],
        set: {
          aliasKey: row.aliasKey,
          trackedModel: row.trackedModel,
          trackedCost: row.trackedCost,
          lastWorkingModel: row.lastWorkingModel,
          pendingOfferModel: row.pendingOfferModel,
          deferredByBudget: row.deferredByBudget,
          lastNotifiedKey: row.lastNotifiedKey,
          updatedAt: row.updatedAt,
        },
      })
      .run();
  }

  deferredLocal(): RoleModelStateRow[] {
    return this.db
      .select()
      .from(roleModelState)
      .where(eq(roleModelState.deferredByBudget, true))
      .all()
      .filter((row) => row.targetKey === "local")
      .map((row) => ({ ...row, role: row.role as Role }));
  }

  persistDecision(
    role: Role,
    provider: string,
    targetKey: string,
    prev: RoleModelStateRow | null,
    decision: import("./newest-model-eval").NewestModelDecision,
    now: string,
    inbox: { find(id: string): InboxItem | undefined; put(item: InboxItem): InboxItem },
  ): void {
    if (decision.action === "noop") {
      if (
        prev &&
        (decision.clearDeferred || decision.clearOffer || decision.updatedCost !== undefined)
      ) {
        this.save({
          ...prev,
          trackedCost: decision.updatedCost !== undefined ? decision.updatedCost : prev.trackedCost,
          deferredByBudget: decision.clearDeferred ? false : prev.deferredByBudget,
          pendingOfferModel: decision.clearOffer ? null : prev.pendingOfferModel,
          updatedAt: now,
        });
      }
      return;
    }
    if (decision.action === "baseline") {
      this.save({
        role,
        provider,
        targetKey,
        aliasKey: decision.aliasKey,
        trackedModel: decision.targetId,
        trackedCost: decision.targetCost,
        lastWorkingModel: prev?.lastWorkingModel ?? null,
        pendingOfferModel: null,
        deferredByBudget: false,
        lastNotifiedKey: null,
        updatedAt: now,
      });
      return;
    }
    if (decision.action === "defer_budget") {
      if (prev && !prev.deferredByBudget) {
        this.save({ ...prev, deferredByBudget: true, updatedAt: now });
      }
      return;
    }
    const mode =
      decision.action === "apply" ? "applied" : decision.action === "offer" ? "offered" : "refused";
    this.save({
      role,
      provider,
      targetKey,
      aliasKey: decision.aliasKey,
      trackedModel: decision.action === "apply" ? decision.toModel : (prev?.trackedModel ?? null),
      trackedCost: decision.action === "apply" ? decision.targetCost : (prev?.trackedCost ?? null),
      lastWorkingModel: prev?.lastWorkingModel ?? null,
      pendingOfferModel: decision.action === "offer" ? decision.toModel : null,
      deferredByBudget: false,
      lastNotifiedKey: decision.notifyKey,
      updatedAt: now,
    });
    if (prev?.lastNotifiedKey === decision.notifyKey) return;
    const id = newestModelInboxId(decision.role, decision.provider, decision.targetKey);
    inbox.put(buildNewestModelInboxItem(mode, decision, inbox.find(id), now));
  }
}

/** Build the Inbox message item for an applied, offered, or refused newest-model update. */
export function buildNewestModelInboxItem(
  mode: "applied" | "offered" | "refused",
  data: NewestModelNoticeData,
  existing: InboxItem | undefined,
  now: string,
): InboxItem {
  const { title, body } = formatNewestModelMessage(mode, data);
  return {
    id: newestModelInboxId(data.role, data.provider, data.targetKey),
    kind: "message",
    status: "open",
    priority: mode === "applied" ? "normal" : "high",
    notify: "needs_you",
    title,
    body,
    projectId: null,
    sessionId: null,
    threadId: null,
    itemId: null,
    requestId: null,
    issue: null,
    pr: null,
    automationRunId: null,
    modelUpdate: {
      role: data.role,
      provider: data.provider,
      targetKey: data.targetKey,
      fromModel: data.fromModel,
      toModel: data.toModel,
      mode,
      reason: data.reason,
      source: data.source,
      canStay: data.canStay,
      cannotStayReason: data.cannotStayReason,
    },
    createdAt: existing?.status === "open" ? existing.createdAt : now,
    updatedAt: now,
    resolvedAt: null,
    resolution: null,
  };
}
