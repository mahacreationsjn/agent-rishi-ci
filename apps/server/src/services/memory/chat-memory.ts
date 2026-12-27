import {
  type AgentMemory,
  lessonKey,
  MEMORY_DEFAULT_MAX_TOKENS,
  OWNER_MEMORY_SCOPE,
  type RawEventEnvelope,
  type Session,
} from "@agent-rishi/contracts";
import type { Db } from "../../db/client";
import { errorMessage, ServiceError } from "../errors";
import { briefBlock, estimateTokens, givenIn, line } from "./brief-block";
import { keyWords, wordMatcher } from "./match";
import { MemoryManager } from "./memory-manager";
import { copiedFrom, cut, type MemorySources, TITLE_MAX } from "./sources";
import { isLearned, isUsable, isWaiting, WorkMemory } from "./work-memory";

/** Most turns a conversation goes without the whole memory, in case it compacted unseen. */
export const GIVE_AGAIN_AFTER_TURNS = 15;
/** Most tokens of project notes in a PM's turn, so what the user said has room too. */
const NOTES_TOKENS = MEMORY_DEFAULT_MAX_TOKENS / 2;
/** Most of a conversation's message that memories are matched with. */
const TASK_TEXT_MAX = 4_000;
/** Most the user can have remembered per scope: all of it goes into conversations. */
const REMEMBERED_MAX = 100;
const RECALL_MAX = 30;

export interface ChatMemoryDeps {
  db: Db;
  /** The project's notes file; empty when there is none. */
  notes: (projectId: string) => string;
  /** The project's lessons that may steer an agent now (`lessonsReady`). */
  lessons: (projectId: string) => MemorySources["lessons"];
  /** The memory is on (`Settings.memory`). Default: on. */
  on?: () => boolean;
  /** Agents' work uses it too (`Settings.memory.inAgentWork`). Default: off. */
  inWork?: () => boolean;
  /** Values no entry may hold, such as the Vault's. */
  knownValues?: () => readonly string[];
  /** The messages a conversation was sent, oldest first, as its transcript keeps them. */
  sent?: (session: Session) => readonly string[];
  log?: (message: string) => void;
}

/** What a turn gets from the memory. It counts as given once the runner took the turn. */
export interface GivenMemory {
  text: string;
  delivered: () => void;
}

const NOTHING: GivenMemory = { text: "", delivered: () => {} };

interface Conversation {
  /** What it was given, by id: the version and the title. */
  given: Map<string, { version: number; title: string }>;
  turns: number;
}

/** Shortest remembered text that counts as quoted; shorter ones are words anybody writes. */
const QUOTE_MIN = 12;

/**
 * The memory in the orchestrator's and the PMs' conversations (§8.5). The orchestrator gets all
 * the user asked to remember for every project, with no token limit. A PM gets that, what they
 * said for its project, and the notes and lessons about its message, in at most 600 tokens a
 * turn. Each entry is given once per conversation, and again after it was compacted; one that
 * changed or went since is said to no longer hold.
 */
export class ChatMemory {
  /** The memory in agents' work. */
  readonly work: WorkMemory;
  private readonly manager: MemoryManager;
  private readonly conversations = new Map<string, Conversation>();

  constructor(private readonly deps: ChatMemoryDeps) {
    this.manager = new MemoryManager(deps.db, deps.knownValues);
    this.work = new WorkMemory({
      manager: this.manager,
      sync: (projectId) => this.sync(projectId),
      on: () => this.on() && (deps.inWork?.() ?? false),
      log: deps.log,
    });
  }

  /** Whether conversations get the memory; off, only the user's own page reads and changes it. */
  on(): boolean {
    return this.deps.on?.() ?? true;
  }

  /**
   * What to add to a role session's turn about `text`. In one that has the role read what people
   * on GitHub wrote (`outside`), nothing the user asked to remember. Never throws.
   */
  forTurn(session: Session, text: string, opts: { outside?: boolean } = {}): GivenMemory {
    try {
      if (!this.on()) {
        // Turned on again, the conversation gets the whole: much may have changed meanwhile.
        this.conversations.delete(session.id);
        return NOTHING;
      }
      return this.gather(session, text, opts.outside === true);
    } catch (error) {
      this.deps.log?.(`memory for ${session.role} ${session.id}: ${errorMessage(error)}`);
      return NOTHING;
    }
  }

  /** A compacted conversation no longer holds what it was given. */
  onEvents(events: readonly RawEventEnvelope[]): void {
    for (const e of events) {
      if (!e.sessionId || !this.conversations.has(e.sessionId)) continue;
      const payload = e.payload as { kind?: string; item?: { kind?: string; code?: string } };
      const compacted =
        (e.type === "agent.turn.started" && payload.kind === "compact") ||
        (e.type === "agent.item.completed" &&
          payload.item?.kind === "notice" &&
          payload.item.code === "context_compacted");
      if (compacted) this.conversations.delete(e.sessionId);
    }
  }

  /** Save what the user asked to remember, for a project or for all (`OWNER_MEMORY_SCOPE`). */
  remember(scope: string, text: string): AgentMemory {
    const said = this.said([scope]);
    const known = said.find((m) => lessonKey(m.content) === lessonKey(text));
    if (known) return known;
    if (said.length >= REMEMBERED_MAX) {
      throw new ServiceError(
        409,
        "memory_full",
        `${REMEMBERED_MAX} things are remembered here already. Forget some first.`,
      );
    }
    const entry = this.manager.observe({
      projectId: scope,
      agentRole: "orchestrator",
      memoryType: scope === OWNER_MEMORY_SCOPE ? "owner_preference" : "project_fact",
      sourceTaskId: "user",
      title: cut(text.trim(), TITLE_MAX),
      content: text,
      trustSource: "owner",
      confidence: 1,
    });
    return this.manager.promote(entry.id, "owner_approval");
  }

  /** Change what the user asked to remember. Conversations hear that the old text is off. */
  edit(id: string, text: string): AgentMemory {
    const entry = this.manager.get(id);
    if (entry.trustSource !== "owner") {
      throw new ServiceError(
        409,
        "memory_is_a_copy",
        "Change it in the project's notes or lessons",
      );
    }
    const same = (m: AgentMemory) => lessonKey(m.content) === lessonKey(text) && m.id !== id;
    if (this.said([entry.projectId]).some(same)) {
      throw new ServiceError(409, "memory_known", "This is remembered here already");
    }
    return this.manager.rewrite(id, cut(text.trim(), TITLE_MAX), text.trim());
  }

  /** Use a note or a lesson again that was kept out of the memory. */
  restore(id: string): AgentMemory {
    if (copiedFrom(id) === null) {
      throw new ServiceError(409, "memory_not_a_copy", "Only a note or a lesson can be taken back");
    }
    return this.manager.restore(id);
  }

  /** Use an agent's suggestion from now on. */
  approve(id: string): AgentMemory {
    return this.work.approve(id);
  }

  /**
   * For the user's own page: all they asked to remember and every suggestion that waits for
   * them, or one project's memory, with what agents learned and its notes and lessons, those
   * kept out too.
   */
  list(projectId?: string): AgentMemory[] {
    if (projectId) this.sync(projectId);
    const entries = projectId
      ? this.manager.listByProject(projectId)
      : [...this.manager.listOwned(), ...this.manager.listUnverified().filter(isWaiting)];
    const dismissed = (m: AgentMemory) => m.verificationStatus === "invalidated";
    return entries
      .filter(
        (m) =>
          m.trustSource === "owner" || copiedFrom(m.id) !== null || (isLearned(m) && !dismissed(m)),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Entries about `query` (all without one), what the user said first. */
  recall(scopes: readonly string[], query = ""): AgentMemory[] {
    for (const scope of scopes) if (scope !== OWNER_MEMORY_SCOPE) this.sync(scope);
    const words = keyWords(query);
    const shared = wordMatcher(words);
    return this.verified(scopes)
      .map((m) => ({ m, n: shared(keyWords(m.content)), said: m.trustSource === "owner" }))
      .filter(({ n }) => words.length === 0 || n > 0)
      .sort((a, b) => b.n - a.n || Number(b.said) - Number(a.said))
      .slice(0, RECALL_MAX)
      .map(({ m }) => m);
  }

  /**
   * Forget an entry. A lesson or a note is only kept out of the memory: its source still has it,
   * and `source` says which. What an agent learned stays known as dismissed, so it isn't
   * suggested again.
   */
  forget(id: string): { memory: AgentMemory; source: "lesson" | "notes" | null } {
    const source = copiedFrom(id);
    const keep = source !== null || isLearned(this.manager.get(id));
    return { memory: keep ? this.manager.invalidate(id) : this.manager.remove(id), source };
  }

  /** What the user asked to remember, word for word somewhere in `text`, if anything is. */
  saidIn(text: string): AgentMemory | undefined {
    const plain = (s: string) =>
      s
        .toLowerCase()
        .replace(/[\s\p{P}\p{Cf}]+/gu, " ")
        .trim();
    const words = plain(text);
    return this.manager.listOwned().find((m) => {
      const said = plain(m.content);
      return said.length >= QUOTE_MIN && words.includes(said);
    });
  }

  private gather(session: Session, text: string, outside: boolean): GivenMemory {
    const projectId = session.role === "pm" ? session.projectId : null;
    if (session.role === "agent" || (session.role === "pm" && !projectId)) return NOTHING;
    if (projectId) this.sync(projectId);
    const scopes = projectId ? [OWNER_MEMORY_SCOPE, projectId] : [OWNER_MEMORY_SCOPE];
    const limit = projectId ? MEMORY_DEFAULT_MAX_TOKENS : Number.POSITIVE_INFINITY;

    const now = this.conversations.get(session.id);
    const whole = !now || now.turns >= GIVE_AGAIN_AFTER_TURNS;
    const before: Conversation = whole ? { given: new Map(), turns: 0 } : now;
    const has = (m: AgentMemory) => before.given.get(m.id)?.version === m.version;

    const entries = projectId ? this.about(projectId, text, has) : [];
    const gone: string[] = [];
    const fits = (more: AgentMemory[], title: string[]) =>
      estimateTokens(briefBlock([...entries, ...more], [...gone, ...title])) <= limit;
    const holds = new Map(this.verified(scopes).map((m) => [m.id, m]));
    const dropped: string[] = [];
    const known = now?.given ?? this.outdated(session, [...holds.values()]);
    for (const [id, { title, version }] of known) {
      if (holds.get(id)?.version === version || !fits([], [title])) continue;
      gone.push(title);
      dropped.push(id);
    }
    if (!outside) {
      for (const m of this.said(scopes)) if (!has(m) && fits([m], [])) entries.push(m);
    }

    return {
      text: briefBlock(entries, gone),
      delivered: () => {
        // What didn't fit to be called off stays known, for the next turn.
        const given = new Map(
          [...known].filter(([id]) => !dropped.includes(id) && (!whole || !holds.has(id))),
        );
        for (const { id, version, title } of entries) given.set(id, { version, title });
        this.conversations.set(session.id, { given, turns: before.turns + 1 });
      },
    };
  }

  /**
   * What a conversation still holds that is no longer so, read from its transcript: after a
   * restart, a compaction or a while with the memory off, nothing else says what it was given.
   */
  private outdated(session: Session, entries: readonly AgentMemory[]): Conversation["given"] {
    const current = new Set(entries.map(line));
    const rows = givenIn(this.deps.sent?.(session) ?? []).filter((row) => !current.has(row));
    return new Map(rows.map((row) => [row, { version: -1, title: cut(row.slice(2), TITLE_MAX) }]));
  }

  /** The project's notes and lessons about `text` that the conversation doesn't have. */
  private about(projectId: string, text: string, has: (m: AgentMemory) => boolean): AgentMemory[] {
    const taskText = text.trim().slice(0, TASK_TEXT_MAX).trim();
    if (!taskText) return [];
    return this.manager.retrieveForTask(
      { projectId, agentRole: "pm", taskText, maxTokens: NOTES_TOKENS },
      new Date(),
      (m) => m.trustSource === "owner" || has(m),
    ).entries;
  }

  /** Copy the project's notes and lessons; when they can't be read, the last copy stays. */
  private sync(projectId: string): void {
    try {
      this.manager.syncSources(projectId, {
        lessons: this.deps.lessons(projectId),
        notesText: this.deps.notes(projectId),
      });
    } catch (error) {
      this.deps.log?.(`memory of project ${projectId}: ${errorMessage(error)}`);
    }
  }

  private verified(scopes: readonly string[]): AgentMemory[] {
    return scopes.flatMap((scope) => this.manager.listByProject(scope)).filter((m) => isUsable(m));
  }

  /** What the user asked to remember, oldest first. */
  private said(scopes: readonly string[]): AgentMemory[] {
    return this.verified(scopes)
      .filter((m) => m.trustSource === "owner")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}
