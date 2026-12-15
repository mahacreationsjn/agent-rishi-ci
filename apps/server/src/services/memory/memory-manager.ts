import { randomUUID } from "node:crypto";
import {
  type AgentMemory,
  isForbiddenMemoryContent,
  type MemoryRetrievalRequest,
  MemoryRetrievalRequest as MemoryRetrievalRequestSchema,
  type MemoryRetrievalResult,
  type MemoryVerificationEvidence,
  type ObserveMemoryInput,
  ObserveMemoryInput as ObserveMemoryInputSchema,
  redactSecrets,
} from "@agent-rishi/contracts";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client";
import { agentMemories } from "../../db/schema";
import { forbidden, notFound, ServiceError } from "../errors";
import { briefBlock, estimateTokens } from "./brief-block";
import { keyWords, wordMatcher } from "./match";
import { type MemorySources, type SourceSync, syncSources } from "./sources";

/**
 * Unified Verified Sub-Agent Memory (`MemoryManager`, Phase M7).
 *
 * Guarantees:
 * 1. Every new observation enters as `unverified`.
 * 2. Promotion to `verified` requires explicit evidence and refuses untrusted authors/commenters.
 * 3. Vault secrets, owner approvals, budget ledger, and security policies are rejected at write time.
 * 4. Strict project scoping (0 cross-project leaks) & strict independent reviewer isolation.
 * 5. Only entries that share a word with the task, at most Top-K, within the token budget.
 */

function rowToMemory(row: typeof agentMemories.$inferSelect): AgentMemory {
  return {
    id: row.id,
    projectId: row.projectId,
    agentRole: row.agentRole,
    memoryType: row.memoryType,
    sourceTaskId: row.sourceTaskId,
    title: row.title,
    content: row.content,
    keywords: row.keywords,
    confidence: row.confidence,
    verificationStatus: row.verificationStatus,
    verificationEvidence: row.verificationEvidence ?? null,
    trustSource: row.trustSource,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt ?? null,
    eligibleAt: row.eligibleAt ?? null,
    version: row.version,
  };
}

export class MemoryManager {
  constructor(private readonly db: Db) {}

  /** Record a new observation. Always starts `unverified` and blocks secrets/governance records. */
  observe(raw: ObserveMemoryInput, now = new Date()): AgentMemory {
    const input = ObserveMemoryInputSchema.parse(raw);
    if ([input.title, input.content, ...input.keywords].some(isForbiddenMemoryContent)) {
      throw new ServiceError(
        400,
        "forbidden_memory_content",
        "Secrets, Vault values, and governance/budget records cannot be stored in agent_memories",
      );
    }
    const ts = now.toISOString();
    const eligibleAt =
      input.delayMs && input.delayMs > 0
        ? new Date(now.getTime() + input.delayMs).toISOString()
        : null;
    const row: typeof agentMemories.$inferInsert = {
      id: randomUUID(),
      projectId: input.projectId,
      agentRole: input.agentRole,
      memoryType: input.memoryType,
      sourceTaskId: input.sourceTaskId,
      // Opaque strings that may be a secret are masked, as in lessons.
      title: redactSecrets(input.title),
      content: redactSecrets(input.content),
      keywords: input.keywords.map(redactSecrets),
      confidence: input.confidence,
      verificationStatus: "unverified",
      verificationEvidence: null,
      trustSource: input.trustSource,
      createdAt: ts,
      lastUsedAt: ts,
      expiresAt: input.expiresAt ?? null,
      eligibleAt,
      version: 1,
    };
    this.db.insert(agentMemories).values(row).run();
    return rowToMemory(this.getRowOrThrow(row.id));
  }

  /** Promote an `unverified` entry to `verified` only on concrete verification evidence. */
  promote(
    memoryId: string,
    evidence: MemoryVerificationEvidence,
    opts: {
      untrustedCommentersPresent?: boolean;
      bypassDelay?: boolean;
      now?: Date;
      confidenceBoost?: number;
    } = {},
  ): AgentMemory {
    const row = this.getRowOrThrow(memoryId);
    if (row.trustSource === "untrusted" || opts.untrustedCommentersPresent) {
      throw forbidden(
        "Untrusted author or commenter work cannot be promoted to verified memory",
        "untrusted_memory_source",
      );
    }
    if (row.verificationStatus === "invalidated") {
      throw new ServiceError(
        409,
        "memory_invalidated",
        "Invalidated memory cannot be promoted without a new observation",
      );
    }
    const now = opts.now ?? new Date();
    if (
      !opts.bypassDelay &&
      evidence !== "owner_approval" &&
      row.eligibleAt &&
      Date.parse(row.eligibleAt) > now.getTime()
    ) {
      throw new ServiceError(
        409,
        "memory_delay_active",
        "Memory entry is still within its verification review delay window",
      );
    }
    const nextConfidence = Math.min(1, row.confidence + (opts.confidenceBoost ?? 0.25));
    this.db
      .update(agentMemories)
      .set({
        verificationStatus: "verified",
        verificationEvidence: evidence,
        confidence: Math.round(nextConfidence * 1000) / 1000,
        lastUsedAt: now.toISOString(),
        version: row.version + 1,
      })
      .where(eq(agentMemories.id, memoryId))
      .run();
    return rowToMemory(this.getRowOrThrow(memoryId));
  }

  /** Mark a memory entry as `invalidated` so it is excluded from all future retrieval. */
  invalidate(memoryId: string, now = new Date()): AgentMemory {
    const row = this.getRowOrThrow(memoryId);
    this.db
      .update(agentMemories)
      .set({
        verificationStatus: "invalidated",
        lastUsedAt: now.toISOString(),
        version: row.version + 1,
      })
      .where(eq(agentMemories.id, memoryId))
      .run();
    return rowToMemory(this.getRowOrThrow(memoryId));
  }

  /** Erase an entry. A copy of a lesson or a note would come back: `invalidate` it. */
  remove(memoryId: string): AgentMemory {
    const row = this.getRowOrThrow(memoryId);
    this.db.delete(agentMemories).where(eq(agentMemories.id, memoryId)).run();
    return rowToMemory(row);
  }

  get(memoryId: string): AgentMemory {
    return rowToMemory(this.getRowOrThrow(memoryId));
  }

  /** List all memories strictly scoped to a single project. */
  listByProject(projectId: string): AgentMemory[] {
    return this.db
      .select()
      .from(agentMemories)
      .where(eq(agentMemories.projectId, projectId))
      .all()
      .map(rowToMemory);
  }

  /**
   * Task-aware selective retrieval of Top-K verified entries within `maxTokens`.
   * Strictly enforces project isolation and Independent Reviewer isolation. Entries `skip` picks
   * out (those the conversation has) don't count as candidates.
   */
  retrieveForTask(
    raw: MemoryRetrievalRequest,
    now = new Date(),
    skip: (entry: AgentMemory) => boolean = () => false,
  ): MemoryRetrievalResult {
    const req = MemoryRetrievalRequestSchema.parse(raw);
    const nowMs = now.getTime();

    const verifiedRows = this.db
      .select()
      .from(agentMemories)
      .where(
        and(
          eq(agentMemories.projectId, req.projectId),
          eq(agentMemories.verificationStatus, "verified"),
        ),
      )
      .all()
      .map(rowToMemory);

    const eligible = verifiedRows.filter((entry) => {
      if (skip(entry)) return false;
      if (entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs) return false;
      if (entry.eligibleAt && Date.parse(entry.eligibleAt) > nowMs) return false;

      if (req.agentRole === "reviewer") {
        // Independent Reviewer Isolation: never expose builder/other roles' notes or session/episodic reasoning.
        const isRepoFact = entry.memoryType === "project_fact";
        const isOwnReviewerLesson =
          entry.agentRole === "reviewer" && entry.memoryType === "agent_long_term";
        return isRepoFact || isOwnReviewerLesson;
      }

      return entry.memoryType === "project_fact" || entry.agentRole === req.agentRole;
    });

    // Only what shares a word with the task, however sure the rest is.
    const sharedWith = wordMatcher(
      keyWords([req.taskText, ...req.changedModules, ...req.errorSignatures].join(" ")),
    );
    const matching = eligible
      .map((entry) => {
        const words = keyWords([entry.title, entry.content, ...entry.keywords].join(" "));
        const shared = sharedWith(words);
        return { entry, shared, score: shared * 2 + entry.confidence };
      })
      .filter((m) => m.shared > 0)
      .sort((a, b) => b.score - a.score || b.entry.lastUsedAt.localeCompare(a.entry.lastUsedAt));

    const selected: AgentMemory[] = [];
    for (const { entry } of matching) {
      if (selected.length >= req.topK) break;
      if (estimateTokens(briefBlock([...selected, entry])) <= req.maxTokens) selected.push(entry);
    }

    if (selected.length > 0) {
      this.db
        .update(agentMemories)
        .set({ lastUsedAt: now.toISOString() })
        .where(
          inArray(
            agentMemories.id,
            selected.map((e) => e.id),
          ),
        )
        .run();
    }

    const block = briefBlock(selected);
    return {
      entries: selected,
      totalCandidates: eligible.length,
      estimatedTokens: estimateTokens(block),
      truncated: selected.length < matching.length,
      briefBlock: block,
    };
  }

  /** Bring the copy of the factory's lessons and the project notes up to date (`sources.ts`). */
  syncSources(projectId: string, sources: MemorySources): SourceSync {
    return syncSources(this.db, projectId, sources);
  }

  private getRowOrThrow(id: string): typeof agentMemories.$inferSelect {
    const row = this.db.select().from(agentMemories).where(eq(agentMemories.id, id)).get();
    if (!row) throw notFound(`Memory ${id} not found`, "memory_not_found");
    return row;
  }
}
