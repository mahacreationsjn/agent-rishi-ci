import {
  type InboxItem,
  type ModelInfo,
  NEWEST_MODEL_INBOX_PREFIX,
  type Role,
} from "@agent-rishi/contracts";
import type { RunnerPort } from "../runner-port";
import { billingFromAuthMethod } from "../usage/billing";
import type { RoleModelStateRow } from "./newest-model-eval";

/** Snapshot signature of a provider's model list so unchanged broadcasts do no work. */
export function listSignature(models: readonly ModelInfo[]): string {
  return JSON.stringify(
    models.map((m) => [m.id, m.resolvedId ?? null, Boolean(m.isDefault), m.cost ?? null]),
  );
}

/**
 * One canonical target key per runner everywhere: `"local"` for the home runner, and the remote
 * runner's own `runnerId()` for WSL/SSH targets.
 */
export function runnerTargetKey(runner: RunnerPort): string {
  if (!runner.remote) return "local";
  return runner.runnerId() || "remote";
}

/**
 * Resolve billing check status from `authMethod`: `undefined` means setup hasn't finished its
 * first check since start, while `null` (or an unrecognized method) means checked and unknown.
 */
export function billingFromAuthLookup(
  authMethod: ((provider: string) => string | null | undefined) | undefined,
  provider: string,
): { billingChecked: boolean; apiKeyBilling: boolean } {
  if (!authMethod) return { billingChecked: true, apiKeyBilling: false };
  const method = authMethod(provider);
  if (method === undefined) return { billingChecked: false, apiKeyBilling: false };
  return { billingChecked: true, apiKeyBilling: billingFromAuthMethod(method) === "api" };
}

/** Pending offer or refusal persisted in the open Inbox item for `(role, provider, targetKey)`. */
export interface PendingModelUpdate {
  mode: "offered" | "refused";
  fromModel: string | null;
  toModel: string;
  reason: string;
  canStay: boolean;
  cannotStayReason: string | null;
}

/** Deterministic Inbox item id per `(role, provider, targetKey)`. */
export function newestModelInboxId(role: Role, provider: string, targetKey: string): string {
  return `${NEWEST_MODEL_INBOX_PREFIX}${role}:${provider}:${targetKey}`;
}

/** Read the open offer or refusal Inbox item matching `state`, if any. */
export function readPendingModelUpdate(
  inbox: { find(id: string): InboxItem | undefined },
  role: Role,
  provider: string,
  targetKey: string,
  state: RoleModelStateRow | null,
): PendingModelUpdate | null {
  if (!state) return null;
  const hasPending =
    state.pendingOfferModel !== null || state.lastNotifiedKey?.startsWith("refuse:") === true;
  if (!hasPending) return null;
  const item = inbox.find(newestModelInboxId(role, provider, targetKey));
  const update = item?.status === "open" ? item.modelUpdate : null;
  if (!update || (update.mode !== "offered" && update.mode !== "refused")) return null;
  if (update.fromModel !== state.trackedModel) return null;
  return {
    mode: update.mode,
    fromModel: update.fromModel,
    toModel: update.toModel,
    reason: update.reason,
    canStay: update.canStay,
    cannotStayReason: update.cannotStayReason,
  };
}

function parsePendingRefusal(
  notifyKey: string | null | undefined,
  trackedModel: string | null | undefined,
): string | null {
  if (!notifyKey?.startsWith("refuse:")) return null;
  const rest = notifyKey.slice("refuse:".length);
  const sep = rest.indexOf(":");
  if (sep < 0) return "Waiting because the newer model was refused.";
  const kind = rest.slice(0, sep);
  const body = rest.slice(sep + 1);
  if (trackedModel && body.startsWith(`${trackedModel}->`)) {
    const afterArrow = body.slice(trackedModel.length + 2);
    const detailSep = afterArrow.indexOf(":");
    const toModel = detailSep >= 0 ? afterArrow.slice(0, detailSep) : afterArrow;
    const detail = detailSep >= 0 ? afterArrow.slice(detailSep + 1) : "";
    if (kind === "profile" && detail) return detail;
    if (kind === "budget") {
      return detail
        ? `Stopped by a budget (${detail}) for ${toModel}.`
        : `Stopped by a budget for ${toModel}.`;
    }
    return `Waiting because ${toModel} was refused.`;
  }
  const detailSep = body.indexOf(":");
  const transition = detailSep >= 0 ? body.slice(0, detailSep) : body;
  const detail = detailSep >= 0 ? body.slice(detailSep + 1) : "";
  const arrow = transition.indexOf("->");
  if (arrow >= 0) {
    const fromModel = transition.slice(0, arrow);
    const toModel = transition.slice(arrow + 2);
    if (trackedModel && fromModel !== trackedModel) return null;
    if (kind === "profile" && detail) return detail;
    if (kind === "budget") {
      return detail
        ? `Stopped by a budget (${detail}) for ${toModel}.`
        : `Stopped by a budget for ${toModel}.`;
    }
    return `Waiting because ${toModel} was refused.`;
  }
  return detail || "Waiting because the newer model was refused.";
}

/**
 * When a provider's model list is unreadable, preserve any pending offer or refusal for the same
 * `(role, provider, targetKey, aliasKey)`: start on `fromModel` if its own id was listed before,
 * else block with the same reason instead of falling back to the alias.
 */
export function pendingDecisionWhileUnreadable(
  state: RoleModelStateRow | null,
  aliasKey: string | null,
  pendingUpdate: PendingModelUpdate | null | undefined,
  offerReason: string,
): { action: "noop"; effectiveModel: string | null; blockedReason?: string } | null {
  if (!state || (state.aliasKey ?? null) !== aliasKey) return null;
  if (pendingUpdate && pendingUpdate.fromModel === state.trackedModel) {
    if (pendingUpdate.canStay && pendingUpdate.fromModel) {
      return { action: "noop", effectiveModel: pendingUpdate.fromModel };
    }
    const blockedReason =
      `${pendingUpdate.reason} ${pendingUpdate.canStay ? "" : (pendingUpdate.cannotStayReason ?? "")}`.trim();
    return { action: "noop", effectiveModel: null, blockedReason };
  }
  if (state.pendingOfferModel) {
    const current = state.trackedModel ? ` (currently ${state.trackedModel})` : "";
    return {
      action: "noop",
      effectiveModel: null,
      blockedReason: `Waiting on your choice for ${state.pendingOfferModel}${current}: ${offerReason}`,
    };
  }
  const refusal = parsePendingRefusal(state.lastNotifiedKey, state.trackedModel);
  if (refusal) {
    return { action: "noop", effectiveModel: null, blockedReason: refusal };
  }
  return null;
}
