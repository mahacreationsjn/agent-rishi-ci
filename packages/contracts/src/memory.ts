import { z } from "zod";
import { Id, Timestamp } from "./common";
import { redactAndCount } from "./redact";

/**
 * Phase M7: Unified Verified Sub-Agent Memory (`MemoryManager`) contracts.
 * Enforces role-based, project-scoped, evidence-verified memory with strict reviewer isolation
 * and protection against secrets, approvals, budget ledger, and untrusted-author pollution.
 */

/** The `projectId` of what the user asked to remember for every project. */
export const OWNER_MEMORY_SCOPE = "__owner__";

export const MEMORY_DEFAULT_TOP_K = 5;
export const MEMORY_DEFAULT_MAX_TOKENS = 600;

export const MemoryAgentRole = z.enum([
  "planner",
  "researcher",
  "builder",
  "tester",
  "reviewer",
  "qa",
  "architect",
  "pm",
  "orchestrator",
]);
export type MemoryAgentRole = z.infer<typeof MemoryAgentRole>;

export const MemoryType = z.enum([
  "session",
  "agent_long_term",
  "project_fact",
  "episodic",
  /** What the user asked to remember for every project (`OWNER_MEMORY_SCOPE`). */
  "owner_preference",
]);
export type MemoryType = z.infer<typeof MemoryType>;

export const MemoryVerificationStatus = z.enum(["unverified", "verified", "invalidated"]);
export type MemoryVerificationStatus = z.infer<typeof MemoryVerificationStatus>;

export const MemoryVerificationEvidence = z.enum([
  "test_pass",
  "ci_green",
  "reviewer_verdict",
  "owner_approval",
  "legacy_migration",
]);
export type MemoryVerificationEvidence = z.infer<typeof MemoryVerificationEvidence>;

export const MemoryTrustSource = z.enum(["trusted", "untrusted", "owner"]);
export type MemoryTrustSource = z.infer<typeof MemoryTrustSource>;

export const AgentMemory = z.strictObject({
  id: Id,
  projectId: Id,
  agentRole: MemoryAgentRole,
  memoryType: MemoryType,
  sourceTaskId: z.string().min(1),
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(2_000),
  keywords: z.array(z.string().min(1).max(80)).max(24).default([]),
  confidence: z.number().min(0).max(1).default(0.5),
  verificationStatus: MemoryVerificationStatus.default("unverified"),
  verificationEvidence: MemoryVerificationEvidence.nullable().default(null),
  trustSource: MemoryTrustSource.default("trusted"),
  createdAt: Timestamp,
  lastUsedAt: Timestamp,
  expiresAt: Timestamp.nullable().default(null),
  eligibleAt: Timestamp.nullable().default(null),
  version: z.number().int().min(1).default(1),
});
export type AgentMemory = z.infer<typeof AgentMemory>;

export const ObserveMemoryInput = z.strictObject({
  projectId: Id,
  agentRole: MemoryAgentRole,
  memoryType: MemoryType,
  sourceTaskId: z.string().min(1),
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(2_000),
  keywords: z.array(z.string().min(1).max(80)).max(24).default([]),
  confidence: z.number().min(0).max(1).default(0.5),
  trustSource: MemoryTrustSource.default("trusted"),
  expiresAt: Timestamp.nullable().optional(),
  delayMs: z.number().int().min(0).optional(),
});
export type ObserveMemoryInput = z.input<typeof ObserveMemoryInput>;

export const MemoryRetrievalRequest = z.strictObject({
  projectId: Id,
  agentRole: MemoryAgentRole,
  taskText: z.string().trim().min(1).max(4_000),
  changedModules: z.array(z.string().min(1)).max(50).default([]),
  errorSignatures: z.array(z.string().min(1)).max(20).default([]),
  topK: z.number().int().min(1).max(20).default(MEMORY_DEFAULT_TOP_K),
  maxTokens: z.number().int().min(50).max(4_000).default(MEMORY_DEFAULT_MAX_TOKENS),
});
export type MemoryRetrievalRequest = z.input<typeof MemoryRetrievalRequest>;

export const MemoryRetrievalResult = z.strictObject({
  entries: z.array(AgentMemory),
  totalCandidates: z.number().int().min(0),
  estimatedTokens: z.number().int().min(0),
  truncated: z.boolean(),
  briefBlock: z.string(),
});
export type MemoryRetrievalResult = z.infer<typeof MemoryRetrievalResult>;

/** The text of one thing the user asks to remember. */
const MemoryText = z.string().trim().min(3).max(1_000);

/** `POST /api/memories`: remember something, for one project or (null) for every project. */
export const RememberRequest = z.strictObject({
  text: MemoryText,
  projectId: Id.nullable().default(null),
});
export type RememberRequest = z.input<typeof RememberRequest>;

/** `PATCH /api/memories/:id`. Only what the user asked to remember can be changed. */
export const EditMemoryRequest = z.strictObject({ text: MemoryText });
export type EditMemoryRequest = z.infer<typeof EditMemoryRequest>;

/** `GET /api/memories`: what the user asked to remember, or one project's whole memory. */
export const MemoryListQuery = z.object({ projectId: Id.optional() });

/** An entry as the memory page shows it. */
export const MemoryEntry = z.strictObject({
  id: z.string().min(1),
  text: z.string(),
  /** Null: for every project. */
  projectId: Id.nullable(),
  projectName: z.string().nullable(),
  /**
   * `user`: they asked to remember it. Notes and lessons are copies: their source decides.
   * `agent`: a builder learned it at work.
   */
  from: z.enum(["user", "notes", "lesson", "agent"]),
  /** An agent's suggestion that is used only once the user approves it. */
  waiting: z.boolean(),
  /** A copy the user keeps out of the memory, though its source still has it. */
  keptOut: z.boolean(),
  createdAt: Timestamp,
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;

const PROTECTED_RECORDS: readonly RegExp[] = [
  /(?:\bVAULT_SECRET\b|\bVAULT_KEY\b|PRIVATE KEY(?: BLOCK)?-----)/i,
  /\b(?:owner_approval_token|budget_ledger_override|security_policy_bypass)\b/i,
];

/** Whether text looks like a Vault, approval, budget or security-policy record. */
export function isProtectedMemoryRecord(text: string): boolean {
  return PROTECTED_RECORDS.some((re) => re.test(text));
}

/**
 * Whether text holds a secret (as `redactAndCount` finds them, or one of the `known` values, such as
 * the Vault's) or a protected record.
 */
export function isForbiddenMemoryContent(text: string, known: readonly string[] = []): boolean {
  if (known.some((value) => value !== "" && text.includes(value))) return true;
  return isProtectedMemoryRecord(text) || redactAndCount(text).count > 0;
}
