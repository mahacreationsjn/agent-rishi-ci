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
} from "@agent-rishi/contracts";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../../db/client";
import { agentMemories, factoryLessons } from "../../db/schema";
import { forbidden, notFound, ServiceError } from "../errors";

/**
 * Unified Verified Sub-Agent Memory (`MemoryManager`, Phase M7).
 *
 * Guarantees:
 * 1. Every new observation enters as `unverified`.
 * 2. Promotion to `verified` requires explicit evidence and refuses untrusted authors/commenters.
 * 3. Vault secrets, owner approvals, budget ledger, and security policies are rejected at write time.
 * 4. Strict project scoping (0 cross-project leaks) & strict independent reviewer isolation.
 * 5. Task-aware Top-K selective retrieval within token budget (never full-dump).
 */

function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  for (const part of text.toLowerCase().split(/[^a-z0-9_./-]+/)) {
    const clean = part.trim();
    if (clean.length >= 3) out.add(clean);
  }
  return out;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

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
    if (isForbiddenMemoryContent(`${input.title}\n${input.content}`)) {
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
      title: input.title,
      content: input.content,
      keywords: input.keywords,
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
   * Strictly enforces project isolation and Independent Reviewer isolation.
   */
  retrieveForTask(raw: MemoryRetrievalRequest, now = new Date()): MemoryRetrievalResult {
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

    const queryTerms = tokenize(
      [req.taskText, ...req.changedModules, ...req.errorSignatures].join(" "),
    );

    const scored = eligible
      .map((entry) => {
        const entryTerms = tokenize([entry.title, entry.content, ...entry.keywords].join(" "));
        let overlap = 0;
        for (const term of queryTerms) {
          if (entryTerms.has(term)) overlap++;
        }
        const score = overlap * 2 + entry.confidence;
        return { entry, overlap, score };
      })
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.entry.lastUsedAt.localeCompare(a.entry.lastUsedAt);
      });

    const selected: AgentMemory[] = [];
    let usedTokens = 0;
    let truncated = false;

    for (const item of scored) {
      if (selected.length >= req.topK) {
        truncated = true;
        break;
      }
      const line = `- [${item.entry.memoryType}] ${item.entry.title}: ${item.entry.content}`;
      const lineTokens = estimateTokens(line);
      if (usedTokens + lineTokens > req.maxTokens) {
        truncated = true;
        continue;
      }
      selected.push(item.entry);
      usedTokens += lineTokens;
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

    const briefBlock =
      selected.length > 0
        ? [
            "<verified_memory>",
            ...selected.map((e) => `- [${e.memoryType}] ${e.title}: ${e.content}`),
            "</verified_memory>",
          ].join("\n")
        : "";

    return {
      entries: selected,
      totalCandidates: eligible.length,
      estimatedTokens: usedTokens,
      truncated,
      briefBlock,
    };
  }

  /**
   * Backward-compatible idempotent sync of active `factory_lessons` and `.agent-rishi/notes.md`
   * into `agent_memories`.
   */
  syncLegacySources(
    projectId: string,
    opts: { projectNotesText?: string; now?: Date } = {},
  ): { migratedLessons: number; migratedNotes: number } {
    const ts = (opts.now ?? new Date()).toISOString();
    const lessons = this.db
      .select()
      .from(factoryLessons)
      .where(and(eq(factoryLessons.projectId, projectId), isNull(factoryLessons.removedAt)))
      .all();

    let migratedLessons = 0;
    for (const row of lessons) {
      const legacyId = `legacy-lesson-${row.id}`;
      const exists = this.db
        .select({ id: agentMemories.id })
        .from(agentMemories)
        .where(eq(agentMemories.id, legacyId))
        .get();
      if (exists || isForbiddenMemoryContent(row.lesson.text)) continue;
      this.db
        .insert(agentMemories)
        .values({
          id: legacyId,
          projectId,
          agentRole: "reviewer",
          memoryType: "agent_long_term",
          sourceTaskId: `legacy:lesson:${row.key}`,
          title: row.lesson.text.slice(0, 80),
          content: row.lesson.text,
          keywords: [...tokenize(row.lesson.text)].slice(0, 12),
          confidence: 0.9,
          verificationStatus: "verified",
          verificationEvidence: "legacy_migration",
          trustSource: "trusted",
          createdAt: row.lesson.createdAt,
          lastUsedAt: row.lastSeenAt,
          expiresAt: null,
          eligibleAt: null,
          version: 1,
        })
        .run();
      migratedLessons++;
    }

    let migratedNotes = 0;
    const noteLines = (opts.projectNotesText ?? "")
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*[-*]\s*/, "").trim())
      .filter((l) => l.length >= 8 && !l.startsWith("#"));
    for (let i = 0; i < noteLines.length; i++) {
      const line = noteLines[i] ?? "";
      if (isForbiddenMemoryContent(line)) continue;
      const noteId = `legacy-note-${projectId}-${i}`;
      const exists = this.db
        .select({ id: agentMemories.id })
        .from(agentMemories)
        .where(eq(agentMemories.id, noteId))
        .get();
      if (exists) continue;
      this.db
        .insert(agentMemories)
        .values({
          id: noteId,
          projectId,
          agentRole: "pm",
          memoryType: "project_fact",
          sourceTaskId: `legacy:notes:${projectId}`,
          title: line.slice(0, 80),
          content: line,
          keywords: [...tokenize(line)].slice(0, 12),
          confidence: 0.95,
          verificationStatus: "verified",
          verificationEvidence: "legacy_migration",
          trustSource: "owner",
          createdAt: ts,
          lastUsedAt: ts,
          expiresAt: null,
          eligibleAt: null,
          version: 1,
        })
        .run();
      migratedNotes++;
    }

    return { migratedLessons, migratedNotes };
  }

  private getRowOrThrow(id: string): typeof agentMemories.$inferSelect {
    const row = this.db.select().from(agentMemories).where(eq(agentMemories.id, id)).get();
    if (!row) throw notFound(`Memory ${id} not found`, "memory_not_found");
    return row;
  }
}
