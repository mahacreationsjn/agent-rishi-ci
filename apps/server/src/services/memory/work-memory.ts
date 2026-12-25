import {
  type AgentMemory,
  cleanLessons,
  type FactoryItem,
  LESSON_BRIEF_DELAY_MS,
  lessonKey,
  MEMORY_DEFAULT_MAX_TOKENS,
  OWNER_MEMORY_SCOPE,
  type Session,
} from "@agent-rishi/contracts";
import { errorMessage, ServiceError } from "../errors";
import { briefBlock, estimateTokens, SAID_IN_BRIEF } from "./brief-block";
import { keyWords, wordMatcher } from "./match";
import type { MemoryManager } from "./memory-manager";
import { copiedFrom, cut, TITLE_MAX } from "./sources";

/** Most suggestions of a project that wait for the user; more are left out. */
const WAITING_MAX = 30;
const TASK_TEXT_MAX = 4_000;
/** Smallest limit a retrieval takes. */
const NOTES_MIN_TOKENS = 50;

export interface WorkMemoryDeps {
  manager: MemoryManager;
  /** Bring a project's copies of its notes and lessons up to date. */
  sync: (projectId: string) => void;
  /** Agents' work uses the memory (`Settings.memory.inAgentWork`). */
  on: () => boolean;
  log?: (message: string) => void;
}

/** Whether a builder learned this at work, rather than a person saying or a file holding it. */
export const isLearned = (m: AgentMemory) =>
  m.trustSource === "trusted" && copiedFrom(m.id) === null;

/** A builder's suggestion nobody approved and no merge confirmed yet. */
export const isWaiting = (m: AgentMemory) => isLearned(m) && m.verificationStatus === "unverified";

/** Whether an entry may be used at `now`: what a merge confirmed waits a day for the user. */
export const isUsable = (m: AgentMemory, now = new Date()) =>
  m.verificationStatus === "verified" &&
  (!m.eligibleAt || Date.parse(m.eligibleAt) <= now.getTime());

const sourceOf = (item: Pick<FactoryItem, "id">) => `factory:${item.id}`;

/**
 * The memory in agents' work (§8.5): what briefs carry of it, and what builders learn. A
 * builder's suggestion is used once the user approves it, for everyone; or, for later builders
 * only, a day after CI on the default branch passed on the merged work it came from. Callers
 * check that no stranger has a part in the work (`lessons.ts`).
 */
export class WorkMemory {
  constructor(private readonly deps: WorkMemoryDeps) {}

  on(): boolean {
    return this.deps.on();
  }

  /** The memory block of a factory brief; empty for none. Never throws. */
  forBrief(about: BriefAbout): string {
    return briefBlock(this.entries(about), [], SAID_IN_BRIEF);
  }

  /**
   * What an agent should know for its work, in at most 600 tokens: what the user had remembered
   * for the project, and, if about this work, what they said for every project, the PM's notes
   * and (builders only) what builders learned. The lessons go into briefs whole, on their own.
   */
  entries({ projectId, role, text, paths = [], now = new Date() }: BriefAbout): AgentMemory[] {
    if (!this.on()) return [];
    try {
      this.deps.sync(projectId);
      const shared = wordMatcher(keyWords([text, ...paths].join(" ")));
      const said = this.deps.manager
        .listOwned()
        .filter((m) => isUsable(m, now))
        .map((m) => ({ m, n: shared(keyWords(m.content)) }))
        .filter(
          ({ m, n }) => m.projectId === projectId || (m.projectId === OWNER_MEMORY_SCOPE && n),
        )
        .sort((a, b) => b.n - a.n || a.m.createdAt.localeCompare(b.m.createdAt));
      const picked: AgentMemory[] = [];
      const left = (more: AgentMemory[] = []) =>
        MEMORY_DEFAULT_MAX_TOKENS -
        estimateTokens(briefBlock([...picked, ...more], [], SAID_IN_BRIEF));
      for (const { m } of said) if (left([m]) >= 0) picked.push(m);
      const taskText = text.trim().slice(0, TASK_TEXT_MAX).trim();
      const maxTokens = left();
      if (!taskText || maxTokens < NOTES_MIN_TOKENS) return picked;
      const notes = this.deps.manager.retrieveForTask(
        { projectId, agentRole: role, taskText, changedModules: paths.slice(0, 50), maxTokens },
        now,
        (m) => m.trustSource === "owner" || copiedFrom(m.id) === "lesson",
      );
      return [...picked, ...notes.entries];
    } catch (error) {
      this.deps.log?.(`memory for a ${role} in ${projectId}: ${errorMessage(error)}`);
      return [];
    }
  }

  /**
   * Keep what an agent says it learned as suggestions; how many were new. `item` is the factory
   * work the session does, if any: nothing is taken from its reviewer (who records lessons), nor
   * from work of an untrusted author. Never throws.
   */
  learn(session: Session, item: FactoryItem | undefined, texts: readonly string[]): number {
    const { projectId } = session;
    if (!this.on() || !projectId || session.role !== "agent") return 0;
    if (item && (item.trust !== "trusted" || item.builderSessionId !== session.id)) return 0;
    // Outside the factory nobody checked who wrote the issue or pull request it works on.
    if (!item && (session.issue || /^(issue|pr):/.test(session.workKey))) return 0;
    let kept = 0;
    try {
      this.deps.sync(projectId);
      const there = this.deps.manager.listByProject(projectId);
      // Dismissed ones count: what the user turned down isn't suggested again.
      const known = new Set(there.map((m) => lessonKey(m.content)));
      let room = WAITING_MAX - there.filter(isWaiting).length;
      for (const text of cleanLessons(texts)) {
        if (room <= 0 || known.has(lessonKey(text))) continue;
        this.deps.manager.observe({
          projectId,
          agentRole: "builder",
          memoryType: "agent_long_term",
          sourceTaskId: item ? sourceOf(item) : `session:${session.id}`,
          title: cut(text, TITLE_MAX),
          content: text,
          delayMs: LESSON_BRIEF_DELAY_MS,
        });
        kept++;
        room--;
      }
    } catch (error) {
      this.deps.log?.(`what ${session.id} learned wasn't kept: ${errorMessage(error)}`);
    }
    return kept;
  }

  /** The user approves a suggestion: from now on it holds for everyone in the project. */
  approve(id: string): AgentMemory {
    if (!isWaiting(this.deps.manager.get(id))) {
      throw new ServiceError(409, "memory_not_waiting", "This isn't waiting for your approval");
    }
    return this.deps.manager.promote(id, "owner_approval", { as: { memoryType: "project_fact" } });
  }

  /** The suggestions that came from a factory item and still wait. */
  waitingFrom(item: Pick<FactoryItem, "id" | "projectId">): AgentMemory[] {
    if (!this.on()) return [];
    return this.deps.manager
      .listByProject(item.projectId)
      .filter((m) => isWaiting(m) && m.sourceTaskId === sourceOf(item));
  }

  /** CI passed on the item's merge: what its builder learned is kept for later builders. */
  confirm(item: Pick<FactoryItem, "id" | "projectId">): void {
    for (const { id } of this.waitingFrom(item)) {
      this.deps.manager.promote(id, "ci_green", { bypassDelay: true });
    }
  }
}

export interface BriefAbout {
  projectId: string;
  role: "builder" | "reviewer";
  /** What the work is about; only entries that share a word with it are picked (but the user's own for the project). */
  text: string;
  paths?: readonly string[];
  now?: Date;
}
