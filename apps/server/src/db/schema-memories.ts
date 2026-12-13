import type {
  MemoryAgentRole,
  MemoryTrustSource,
  MemoryType,
  MemoryVerificationEvidence,
  MemoryVerificationStatus,
} from "@agent-rishi/contracts";
import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Unified Verified Sub-Agent Memory table (Phase M7).
 * Stores role-based, project-scoped observations promoted strictly on verified evidence.
 */

const json = <T>(name: string) => text(name, { mode: "json" }).$type<T>();

export const agentMemories = sqliteTable(
  "agent_memories",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    agentRole: text("agent_role").$type<MemoryAgentRole>().notNull(),
    memoryType: text("memory_type").$type<MemoryType>().notNull(),
    sourceTaskId: text("source_task_id").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    keywords: json<string[]>("keywords").notNull(),
    confidence: real("confidence").notNull().default(0.5),
    verificationStatus: text("verification_status")
      .$type<MemoryVerificationStatus>()
      .notNull()
      .default("unverified"),
    verificationEvidence: text("verification_evidence").$type<MemoryVerificationEvidence | null>(),
    trustSource: text("trust_source").$type<MemoryTrustSource>().notNull().default("trusted"),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at").notNull(),
    expiresAt: text("expires_at"),
    eligibleAt: text("eligible_at"),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    index("agent_memories_project_status").on(t.projectId, t.verificationStatus),
    index("agent_memories_project_role").on(t.projectId, t.agentRole),
    index("agent_memories_source_task").on(t.sourceTaskId),
  ],
);
