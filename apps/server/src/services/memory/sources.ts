import { createHash } from "node:crypto";
import {
  type FactoryLesson,
  isProtectedMemoryRecord,
  lessonKey,
  redactSecrets,
} from "@agent-rishi/contracts";
import { and, eq, like } from "drizzle-orm";
import type { Db } from "../../db/client";
import { agentMemories } from "../../db/schema";

/**
 * The memory's copy of what the project already keeps elsewhere (§22): the factory's lessons and
 * the PM's `.agent-rishi/notes.md`. Those stay the source: each sync adds what is new there,
 * updates what changed and removes what is gone, so a forgotten lesson or a deleted note leaves
 * the memory too. A copy someone invalidated stays invalidated while its source has it.
 */
export interface MemorySources {
  /** The lessons briefs may carry now (`lessonsReady`). */
  lessons: readonly Pick<FactoryLesson, "id" | "text" | "createdAt" | "lastSeenAt">[];
  /** The whole notes file; empty when there is none. */
  notesText: string;
  now?: Date;
}

export interface SourceSync {
  added: number;
  updated: number;
  removed: number;
}

/** Ids of copies start with this; everything else has random ids. */
const COPY = "copy:";

/** Where a copy comes from; null for what was saved into the memory itself. */
export function copiedFrom(id: string): "lesson" | "notes" | null {
  if (!id.startsWith(COPY)) return null;
  return id.startsWith(`${COPY}lesson:`) ? "lesson" : "notes";
}
export const TITLE_MAX = 80;
const CONTENT_MAX = 2_000;
/** Shortest note line worth keeping. */
const NOTE_MIN = 8;

type Row = typeof agentMemories.$inferInsert;

export function syncSources(db: Db, projectId: string, sources: MemorySources): SourceSync {
  const now = (sources.now ?? new Date()).toISOString();
  const wanted = new Map<string, Row>();
  const want = (
    id: string,
    row: Pick<Row, "agentRole" | "sourceTaskId" | "confidence">,
    text: string,
    at = now,
    used = at,
  ) => {
    const content = cut(redactSecrets(text), CONTENT_MAX);
    if (!content || isProtectedMemoryRecord(content) || wanted.has(id)) return;
    wanted.set(id, {
      ...row,
      id,
      projectId,
      // A rule of the project: builders and reviewers both get it, as they get lessons today.
      memoryType: "project_fact",
      title: cut(content, TITLE_MAX),
      content,
      keywords: [],
      verificationStatus: "verified",
      verificationEvidence: "legacy_migration",
      trustSource: "trusted",
      createdAt: at,
      lastUsedAt: used,
    });
  };
  for (const l of sources.lessons) {
    const from = {
      agentRole: "reviewer",
      sourceTaskId: `lesson:${l.id}`,
      confidence: 0.9,
    } as const;
    want(`${COPY}lesson:${l.id}`, from, l.text, l.createdAt, l.lastSeenAt);
  }
  for (const note of noteLines(sources.notesText)) {
    // Known by its text: a line that moved is the same note, an edited one is another.
    const key = createHash("sha256").update(lessonKey(note)).digest("hex").slice(0, 24);
    const from = { agentRole: "pm", sourceTaskId: "project-notes", confidence: 0.95 } as const;
    want(`${COPY}note:${projectId}:${key}`, from, note);
  }

  return db.transaction((tx) => {
    const result: SourceSync = { added: 0, updated: 0, removed: 0 };
    const kept = tx
      .select()
      .from(agentMemories)
      .where(and(eq(agentMemories.projectId, projectId), like(agentMemories.id, `${COPY}%`)))
      .all();
    for (const row of kept) {
      const next = wanted.get(row.id);
      wanted.delete(row.id);
      const at = eq(agentMemories.id, row.id);
      if (!next) {
        tx.delete(agentMemories).where(at).run();
        result.removed++;
      } else if (next.content !== row.content) {
        const { title, content } = next;
        tx.update(agentMemories)
          .set({ title, content, version: row.version + 1 })
          .where(at)
          .run();
        result.updated++;
      }
    }
    for (const row of wanted.values()) {
      tx.insert(agentMemories).values(row).run();
      result.added++;
    }
    return result;
  });
}

/**
 * The notes one by one, without list marks and headings: a list item or a paragraph each, its
 * lines joined. Secrets go first: a key can span lines.
 */
function noteLines(text: string): string[] {
  const notes: string[] = [];
  let open = false;
  for (const raw of redactSecrets(text).split(/\r?\n/)) {
    const line = raw.trim();
    const item = /^(?:[-*+]|\d+[.)])\s+/.exec(line);
    if (!line || line.startsWith("#")) open = false;
    else if (open && !item) notes.push(`${notes.pop()} ${line}`);
    else {
      notes.push(line.slice(item?.[0].length ?? 0));
      open = true;
    }
  }
  return notes.filter((n) => n.length >= NOTE_MIN);
}

export function cut(text: string, max: number): string {
  // Don't leave half of a surrogate pair at the cut.
  return text.length <= max
    ? text
    : text
        .slice(0, max)
        .replace(/[\uD800-\uDBFF]$/, "")
        .trimEnd();
}
