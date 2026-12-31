import { z } from "zod";
import { ProviderId, Role } from "./common";
import type { ModelInfo } from "./provider";

/** The placeholder id pickers use for "whatever the CLI itself selects". */
const DEFAULT_MODEL_ID = "default";

/** Id prefix of Inbox messages reporting a role's newest-model change, offer, or refusal. */
export const NEWEST_MODEL_INBOX_PREFIX = "inbox:newest-model:";

/**
 * True when a provider's model list actually names concrete models rather than being empty or
 * holding only the bare `default` placeholder with no `resolvedId`.
 */
export function isReadableModelList(models: readonly ModelInfo[]): boolean {
  return models.some((m) => m.id !== DEFAULT_MODEL_ID || (!!m.resolvedId && m.resolvedId !== m.id));
}

/**
 * The model a role on **Newest** resolves to from provider-reported metadata alone
 * (`ModelInfo.isDefault` and `ModelInfo.resolvedId`). Never inspects model names or versions.
 *
 * - When `configuredModel` is `null`, `undefined`, or `"default"`, follows the entry marked
 *   `isDefault: true` (when it names a concrete model id or reports a `resolvedId`).
 * - When `configuredModel` names a listed alias whose `resolvedId` differs from `id`, follows
 *   that alias's `resolvedId`.
 * - Otherwise returns `null`.
 */
export function newestModelEntry(
  models: readonly ModelInfo[],
  configuredModel?: string | null,
): { targetId: string; alias: string | null; info: ModelInfo } | null {
  if (!isReadableModelList(models)) return null;
  const wanted = configuredModel?.trim() || null;
  if (!wanted || wanted === DEFAULT_MODEL_ID) {
    const entry = models.find(
      (m) =>
        m.isDefault === true &&
        (m.id !== DEFAULT_MODEL_ID || (!!m.resolvedId && m.resolvedId !== m.id)),
    );
    if (!entry) return null;
    const hasResolved = !!entry.resolvedId && entry.resolvedId !== entry.id;
    const targetId = hasResolved ? (entry.resolvedId as string) : entry.id;
    const alias = hasResolved ? entry.id : null;
    return { targetId, alias, info: entry };
  }
  const entry = models.find((m) => m.id === wanted && !!m.resolvedId && m.resolvedId !== m.id);
  if (!entry?.resolvedId) return null;
  return { targetId: entry.resolvedId, alias: entry.id, info: entry };
}

/** Concrete model id that **Newest** resolves to, or `null` when the provider does not say. */
export function newestTarget(
  models: readonly ModelInfo[],
  configuredModel?: string | null,
): string | null {
  return newestModelEntry(models, configuredModel)?.targetId ?? null;
}

/** Whether **Newest** can be offered for a provider (and optional alias) given its model list. */
export function supportsNewest(
  models: readonly ModelInfo[],
  configuredModel?: string | null,
): boolean {
  return newestTarget(models, configuredModel ?? null) !== null;
}

/** Lookup the `ModelInfo` entry matching a concrete model id (`id` or `resolvedId`). */
export function findModelInfo(
  models: readonly ModelInfo[],
  modelId: string | null | undefined,
): ModelInfo | undefined {
  if (!modelId) return undefined;
  return models.find((m) => m.id === modelId) ?? models.find((m) => m.resolvedId === modelId);
}

/**
 * Whether the user can pin the role back to `fromModel` with **Stay on `<old>`**. Only allowed
 * when the provider still lists `fromModel` as its own selectable `id`; alias-only entries that
 * now point at another model explain why staying is not possible.
 */
export function canStayOnModel(
  models: readonly ModelInfo[],
  fromModel: string | null | undefined,
  toModel?: string | null,
): { canStay: true } | { canStay: false; reason: string } {
  if (!fromModel) {
    return { canStay: false, reason: "No earlier model is recorded to stay on." };
  }
  if (models.some((m) => m.id === fromModel)) {
    return { canStay: true };
  }
  const alias =
    models.find((m) => toModel && m.resolvedId === toModel && m.id !== toModel) ??
    models.find((m) => m.resolvedId && m.resolvedId !== m.id);
  if (alias) {
    const target = alias.resolvedId ?? toModel ?? "another model";
    return {
      canStay: false,
      reason: `Your provider only lists the alias (${alias.id}), which now points to ${target}, so you can't stay on ${fromModel}.`,
    };
  }
  return {
    canStay: false,
    reason: `Your provider no longer lists ${fromModel}.`,
  };
}

/**
 * Money rule: returns `true` when moving to the new model must only be **offered** in the Inbox
 * instead of applied automatically.
 *
 * - Always true on an API-key connection or API-key billing.
 * - True when moving from a free model (`cost === "free"`) to a paid or unknown-cost model.
 * - True when moving from an unknown-cost model to a paid model (`cost === "paid"`).
 * - Decided strictly from provider-reported cost metadata, never from model names.
 */
export function requiresOfferForCost(
  oldInfo: Pick<ModelInfo, "cost"> | undefined,
  newInfo: Pick<ModelInfo, "cost"> | undefined,
  opts: { apiKeyBilling: boolean; hasConnection: boolean },
): boolean {
  if (opts.hasConnection || opts.apiKeyBilling) return true;
  if (oldInfo?.cost === "free" && newInfo?.cost !== "free") return true;
  if (oldInfo?.cost === undefined && newInfo?.cost === "paid") return true;
  return false;
}

/** Structured metadata on a newest-model Inbox message. */
export const InboxModelUpdate = z.strictObject({
  role: Role,
  provider: ProviderId,
  /** Target machine key (`"local"` for the home runner, or target id / runner id). */
  targetKey: z.string().min(1).default("local"),
  fromModel: z.string().min(1).nullable(),
  toModel: z.string().min(1),
  mode: z.enum(["applied", "offered", "refused"]),
  reason: z.string().min(1),
  source: z.enum(["sign-in", "api"]),
  canStay: z.boolean(),
  cannotStayReason: z.string().nullable().default(null),
});
export type InboxModelUpdate = z.infer<typeof InboxModelUpdate>;

/** `POST /api/inbox/:id/newest-model` request body. */
export const NewestModelActionRequest = z.strictObject({
  action: z.enum(["stay", "switch"]),
});
export type NewestModelActionRequest = z.infer<typeof NewestModelActionRequest>;
