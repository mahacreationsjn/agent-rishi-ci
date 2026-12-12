import type {
  ExecutionTargetKind,
  ExecutionTargetState,
  RuntimeSandboxCapability,
  WorkspaceIsolationLevel,
} from "@agent-rishi/contracts";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const json = <T>(name: string) => text(name, { mode: "json" }).$type<T>();

/**
 * Execution targets registered on this server (`docs/unified-server-workspace.md`).
 * Builtin rows (`local`, `docker`) are seeded idempotently; custom `wsl` and `ssh` targets
 * are managed via `ExecutionTargetService` and `/api/execution/targets`.
 * Credentials live only in `vault_items` (referenced via `vaultSecretId`).
 */
export const executionTargets = sqliteTable("execution_targets", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind").$type<ExecutionTargetKind>().notNull(),
  isBuiltin: integer("is_builtin", { mode: "boolean" }).notNull().default(false),
  workspaceRoot: text("workspace_root").notNull(),
  configJson: json<Record<string, unknown> | null>("config_json"),
  vaultSecretId: text("vault_secret_id"),
  state: text("state").$type<ExecutionTargetState>().notNull().default("ready"),
  isolationLevel: text("isolation_level")
    .$type<WorkspaceIsolationLevel>()
    .notNull()
    .default("app_guard_only"),
  sandboxCapability: json<RuntimeSandboxCapability | null>("sandbox_capability"),
  lastCheckedAt: text("last_checked_at"),
  lastError: text("last_error"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});
