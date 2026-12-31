import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Per-role, per-provider, per-target state for following a provider's newest model. Persisted so
 * baseline models survive restarts and sign-out/sign-in without posting spurious Inbox messages,
 * and so WSL/SSH targets remember the last model that worked there.
 */
export const roleModelState = sqliteTable(
  "role_model_state",
  {
    role: text("role").notNull(),
    provider: text("provider").notNull(),
    targetKey: text("target_key").notNull(),
    aliasKey: text("alias_key"),
    trackedModel: text("tracked_model"),
    /** Provider-reported cost of `trackedModel` (`"free"` | `"paid"` | null when unknown). */
    trackedCost: text("tracked_cost").$type<"free" | "paid">(),
    lastWorkingModel: text("last_working_model"),
    pendingOfferModel: text("pending_offer_model"),
    deferredByBudget: integer("deferred_by_budget", { mode: "boolean" }).notNull().default(false),
    lastNotifiedKey: text("last_notified_key"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.role, t.provider, t.targetKey] })],
);
