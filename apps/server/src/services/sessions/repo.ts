import {
  agentEventToNewEvent,
  type BudgetHold,
  type ForkSessionRequest,
  type Item,
  type ItemOf,
  type ItemRecord,
  type ListSessionsQuery,
  type NewEvent,
  type Session,
  SessionStartMeta,
  type StartSessionRequest,
  type ThreadItemsPage,
  type ThreadItemsQuery,
  type ToolCallItem,
  type Turn,
  type Usage,
  type UserInput,
  type WorkSummary,
  type WorkspaceRequest,
} from "@agent-rishi/contracts";
import {
  and,
  asc,
  type Column,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../../db/client";
import { rowToItemRecord, rowToSession, rowToTurn } from "../../db/rows";
import { automationRuns, items, sessions, turns } from "../../db/schema";
import { turnsNewestFirst, turnsOldestFirst } from "../../db/turn-order";
import type { EventStore } from "../../events/store";
import { notFound } from "../errors";
import type { RoleFallback } from "../orchestration/role-fallback";
import type { PendingRoleReplacement } from "../orchestration/role-replacement";
import { ACTIVE_RUN_STATUSES, ACTIVE_SESSION_STATUSES } from "./conflicts";
import type { ForkStart } from "./fork";
import type { LaunchFork } from "./launch-options";
import { type RecordedCheckpoint, recordedCheckpoint, turnCheckpoint } from "./recorded-checkpoint";
import { readSessionExecutionStats, readSessionFileEdits } from "./repo-stats";
import { turnLine } from "./turn-line";
import type { UnansweredStart } from "./unanswered-start";

/** Session ids per query of `modelsOf`, so no query has too many parameters. */
const ID_CHUNK = 500;

/** A `file_edit` tool call. */
export type FileEditCall = Extract<ToolCallItem, { toolKind: "file_edit" }>;

/** How a start was left to routing, so release re-routes it (§6, §8 F10b). */
export interface RoutableStart {
  role: "orchestrator" | "pm" | "agent";
  provider?: StartSessionRequest["provider"];
  autonomy?: StartSessionRequest["autonomy"];
  planMode?: boolean;
}

export interface WaitingModelMeta {
  requestedConnectionId?: string | null;
  requestedProvider?: string | null;
  requestedModel?: string | null;
  reason: string;
  blockerKey: string;
}

/** What a queued session needs to start later (kept with its start metadata). */
export interface PendingStart {
  input?: UserInput;
  workspace: WorkspaceRequest;
  fork?: LaunchFork;
  /** Deferred `provider.fork` request when held before the provider call (§8, F10b). */
  forkRequest?: { sourceId: string; req: ForkSessionRequest };
  orderKey?: number;
  operationId?: string;
  heldBy?: BudgetHold[];
  routable?: RoutableStart;
  /** PM-delegated start waiting for an eligible connection/model under project policy. */
  waitingModel?: WaitingModelMeta;
  pmDelegation?: true;
  /** Only a new admission by the factory may launch this pending start. */
  factoryOwned?: { provider: string | null; model: string | null };
  /** A long-lived role's first session is started through role admission. */
  roleOwned?: true;
  /** A run or an accepted trusted-triage intent owns admission of this start. */
  automationOwned?: true;
  triageItemId?: string;
  /** True when the start is also waiting on conflicting work (§8.4 `wait`). */
  conflictWait?: boolean;
  /** True when a runner restarted mid-start and the journal couldn't tell whether it ran. */
  uncertain?: boolean;
}

/** In-flight operation recorded right before sending a command to the runner (§8, F10b). */
export interface DispatchedOperation {
  operationId: string;
  kind: "start" | "fork" | "message" | "compact";
  messageId?: string;
  runnerInstanceId: string | null;
  dispatchedAt: string;
  turnsBefore: number;
  hasInput?: boolean;
  hadResumeToken?: boolean;
  previousStatus?: Session["status"];
}

/** True when a queued start is waiting only on a budget (never a conflict blocker for other work). */
export function isBudgetHeldOnly(meta: StoredStartMeta | null | undefined): boolean {
  const held = meta?.pending?.heldBy;
  return (
    Boolean(held?.length) && !meta?.pending?.conflictWait && (meta?.queuedBehind.length ?? 0) === 0
  );
}

/**
 * Start metadata as stored: the public `SessionStartMeta` plus a pending start, the PR
 * feedback already sent per PR number (`PrFeedbackService`) and, for the orchestrator and PMs,
 * whether their latest turn carries the user's request (`LoopGuard`).
 */
export type StoredStartMeta = SessionStartMeta & {
  /** The start left its CLI to settings, so its target may need another one (`cliThere`). */
  cliFromSettings?: true;
  followNewest?: true; // Model resolved from its role's `followNewest` setting (#156).
  pending?: PendingStart | null;
  dispatched?: DispatchedOperation | null;
  prFeedback?: Record<string, { rounds: number; keys: string[] }>;
  /**
   * Whether the turn this role session's last accepted delivery started carries the user's
   * request (false while a delivery is in flight), so a turn that outlives a server restart
   * keeps it. Absent: never recorded, treated as not the user's.
   */
  turnFromUser?: boolean;
  /**
   * On an orchestrator or PM session: the role's provider setting (`settings.providers.<role>
   * .provider`, `auto` included) the session was started under, or the latest value it was
   * checked against. The role moves to a fresh session only when the setting differs from it
   * (`RoleSessions`). Absent on sessions started before it was recorded, until that setting
   * next changes.
   */
  roleProvider?: string;
  /**
   * On an orchestrator or PM session that runs on a fallback provider because the role's own hit
   * its usage limit (`RoleFallback`): where the role goes back to, and when.
   */
  fallback?: RoleFallback | null;
  /** A replacement whose Usage preview or launch was held. */
  roleReplacement?: PendingRoleReplacement | null;
  /** The old role whose queue remains recoverable if this replacement was interrupted. */
  rolePredecessorId?: string;
  /** A fork's workspace plan (§9): prepared before any start until the worktree exists. */
  forkStart?: ForkStart | null;
  /**
   * The workspace a start asked for (§9), until it is prepared: a first start that fails keeps
   * it, and the next start (a message, a restart) prepares it first. A session never runs in the
   * project folder in place of the worktree it asked for. Absent on sessions started before it
   * existed, and on forks, which keep `forkStart`.
   */
  workspaceStart?: WorkspaceRequest | null;
  /**
   * A handoff's or a review's brief (§9) until a start delivers it: a first start that fails
   * keeps it, and the next start sends it first, with the message that starts it.
   */
  handoffBrief?: UserInput | null;
  /**
   * The session was started or resumed on a provider that keeps its conversations out of its own
   * apps' history (`capabilities.vendorHistory`). When a runner starts, its sweep archives such
   * sessions' conversations that a crash or kill left listed (`ProviderHistoryService.sweep`).
   * Older conversations stay for the user to hide (Settings > Providers).
   */
  vendorHistory?: boolean;
  /**
   * The last start failed only because the runner didn't answer it (`unanswered-start.ts`): no
   * failure of the provider, and the session may still have opened. Cleared once a start or
   * resume of it is answered.
   */
  startUnanswered?: UnansweredStart | null;
};

/**
 * A folder as `SessionRepo.inFolder` compares it: forward slashes, no trailing slash, ASCII
 * lower case (what SQLite's `lower()` does).
 */
export function folderKey(folder: string): string {
  return folder
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Session rows and transcript reads. Every session change goes through the event log. */
export class SessionRepo {
  constructor(
    private readonly db: Db,
    private readonly store: EventStore,
  ) {}

  find(
    id: string,
  ): { session: Session; usage: Usage | null; startMeta: StoredStartMeta | null } | undefined {
    const row = this.db.select().from(sessions).where(eq(sessions.id, id)).get();
    if (!row) return undefined;
    return {
      session: rowToSession(row),
      usage: row.usage ?? null,
      startMeta: row.startMeta ?? null,
    };
  }

  get(id: string): Session {
    const found = this.find(id);
    if (!found) throw notFound(`No session ${id}`, "session_not_found");
    return found.session;
  }

  /** Insert a new session (and its start metadata) in one transaction. */
  create(session: Session, startMeta: StoredStartMeta): void {
    this.store.append(
      [{ type: "session.created", sessionId: session.id, payload: { session } }],
      (tx) => {
        tx.update(sessions).set({ startMeta }).where(eq(sessions.id, session.id)).run();
      },
    );
  }

  /**
   * Apply `change` to the current row and append `session.updated` when it changed. Synchronous
   * end to end, so there is no read-modify-write race with event ingestion.
   */
  update(id: string, change: (s: Session) => Session): Session {
    const current = this.get(id);
    const next = change(current);
    if (next === current) return current;
    const session = { ...next, updatedAt: new Date().toISOString() };
    this.store.append([{ type: "session.updated", sessionId: id, payload: { session } }]);
    return session;
  }

  setStartMeta(id: string, change: (meta: StoredStartMeta | null) => StoredStartMeta): void {
    const meta = change(this.find(id)?.startMeta ?? null);
    this.db.update(sessions).set({ startMeta: meta }).where(eq(sessions.id, id)).run();
  }

  /** Public view of the start metadata. */
  publicStartMeta(meta: StoredStartMeta | null): SessionStartMeta | null {
    if (!meta) return null;
    return SessionStartMeta.parse({
      ...meta,
      ...(meta.pending?.heldBy?.length ? { heldBy: meta.pending.heldBy } : {}),
      ...(meta.pending?.uncertain ? { uncertain: true } : {}),
    });
  }

  list(query: ListSessionsQuery = {}, limit = 1000): Session[] {
    const conditions: SQL[] = [];
    if (query.projectId) conditions.push(eq(sessions.projectId, query.projectId));
    if (query.status?.length) conditions.push(inArray(sessions.status, query.status));
    if (query.workKey) conditions.push(eq(sessions.workKey, query.workKey));
    if (query.role) conditions.push(eq(sessions.role, query.role));
    if (query.ids?.length) conditions.push(inArray(sessions.id, query.ids));
    return this.db
      .select()
      .from(sessions)
      .where(and(...conditions))
      .orderBy(desc(sessions.createdAt))
      .limit(limit)
      .all()
      .map(rowToSession);
  }

  /**
   * The model of each of these sessions that exists (null: the provider's default), by id. Not
   * capped like `list`: a session far down a busy project's list is still found.
   */
  modelsOf(ids: Iterable<string>): Map<string, string | null> {
    const all = [...new Set(ids)];
    const out = new Map<string, string | null>();
    for (let i = 0; i < all.length; i += ID_CHUNK) {
      const rows = this.db
        .select({ id: sessions.id, model: sessions.model })
        .from(sessions)
        .where(inArray(sessions.id, all.slice(i, i + ID_CHUNK)))
        .all();
      for (const r of rows) out.set(r.id, r.model);
    }
    return out;
  }

  /**
   * Every session working in `folder` (its cwd or its worktree), compared without ASCII case,
   * slash style or a trailing slash. Not capped like `list`: cleanup must see each one.
   */
  inFolder(folder: string): Session[] {
    const target = folderKey(folder);
    const key = (column: Column) => sql`lower(rtrim(replace(${column}, ${"\\"}, '/'), '/'))`;
    return this.db
      .select()
      .from(sessions)
      .where(
        or(sql`${key(sessions.cwd)} = ${target}`, sql`${key(sessions.worktreePath)} = ${target}`),
      )
      .all()
      .map(rowToSession);
  }

  /**
   * A project's agent sessions in `status` that aren't archived, newest first. Not capped like
   * `list` (whose cap archived sessions count toward): a one-time cleanup must see each one,
   * however many sessions came after it.
   */
  unarchivedAgents(projectId: string, status: Session["status"][]): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.projectId, projectId),
          eq(sessions.role, "agent"),
          inArray(sessions.status, status),
          isNull(sessions.archivedAt),
        ),
      )
      .orderBy(desc(sessions.createdAt))
      .all()
      .map(rowToSession);
  }

  /**
   * Agent sessions whose worktree hasn't been removed, newest first: what the worktree cleanup
   * sweep checks. Not capped like `list`: a session older than a thousand others is still swept.
   */
  withWorktrees(): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.role, "agent"),
          isNotNull(sessions.worktreePath),
          isNull(sessions.worktreeRemovedAt),
        ),
      )
      .orderBy(desc(sessions.createdAt))
      .all()
      .map(rowToSession);
  }

  /**
   * Every agent session of a project, newest first. Not capped like `list`: archiving a project
   * cleans up each one, however many sessions came after it.
   */
  agentsOf(projectId: string): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.projectId, projectId), eq(sessions.role, "agent")))
      .orderBy(desc(sessions.createdAt))
      .all()
      .map(rowToSession);
  }

  /** Queued sessions, oldest first. */
  queued(): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(eq(sessions.status, "queued"))
      .orderBy(asc(sessions.createdAt))
      .all()
      .map(rowToSession);
  }

  interruptedRoleReplacements(): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(sql`
      json_extract(${sessions.startMeta}, '$.roleReplacement.phase') = 'retiring'
    `)
      .all()
      .map(rowToSession);
  }

  roleSuccessor(id: string): Session | undefined {
    const row = this.db
      .select()
      .from(sessions)
      .where(
        and(
          isNull(sessions.archivedAt),
          sql`
      json_extract(${sessions.startMeta}, '$.rolePredecessorId') = ${id}
    `,
        ),
      )
      .orderBy(desc(sessions.createdAt))
      .get();
    return row ? rowToSession(row) : undefined;
  }

  forAutomationRun(runId: string): Session | undefined {
    const row = this.db.select().from(sessions).where(eq(sessions.automationRunId, runId)).get();
    return row ? rowToSession(row) : undefined;
  }

  /** Every queued session with its start metadata, oldest first (§8, F10b). */
  queuedWithMeta(): Array<{ session: Session; meta: StoredStartMeta | null }> {
    return this.db
      .select()
      .from(sessions)
      .where(eq(sessions.status, "queued"))
      .orderBy(asc(sessions.createdAt))
      .all()
      .map((r) => ({ session: rowToSession(r), meta: r.startMeta ?? null }));
  }

  /** Sessions that currently record an in-flight runner operation (`startMeta.dispatched`). */
  sessionsWithDispatchedOp(): Array<{ session: Session; meta: StoredStartMeta }> {
    return this.db
      .select()
      .from(sessions)
      .where(sql`json_extract(${sessions.startMeta}, '$.dispatched') IS NOT NULL`)
      .all()
      .flatMap((r) =>
        r.startMeta?.dispatched ? [{ session: rowToSession(r), meta: r.startMeta }] : [],
      );
  }

  /** Running or queued work in a project: sessions and automation runs (§8.4). */
  activeWork(projectId: string | null): WorkSummary[] {
    return this.workRows(projectId, false);
  }

  /**
   * Running or queued work that counts as a conflict blocker (§8.4, §8 F10b): excludes starts
   * held only by a budget, which never block other queued work.
   */
  conflictWork(projectId: string | null): WorkSummary[] {
    return this.workRows(projectId, true);
  }

  private workRows(projectId: string | null, excludeBudgetHeldOnly: boolean): WorkSummary[] {
    const rawSessionRows = this.db
      .select()
      .from(sessions)
      .where(
        and(
          projectId === null ? undefined : eq(sessions.projectId, projectId),
          inArray(sessions.status, [...ACTIVE_SESSION_STATUSES]),
        ),
      )
      .orderBy(asc(sessions.createdAt))
      .all()
      .filter((r) => r.projectId === projectId)
      .filter(
        (r) => !excludeBudgetHeldOnly || !(r.status === "queued" && isBudgetHeldOnly(r.startMeta)),
      );
    const sessionRows = rawSessionRows.map((r) => ({
      session: rowToSession(r),
      heldBy: r.status === "queued" ? r.startMeta?.pending?.heldBy : undefined,
    }));
    const runRows = this.db
      .select()
      .from(automationRuns)
      .where(inArray(automationRuns.status, [...ACTIVE_RUN_STATUSES]))
      .all()
      // A run whose session is listed already is the same work; list it once.
      .filter((r) => r.projectId === projectId)
      .filter((r) => !excludeBudgetHeldOnly || r.status !== "held")
      .filter((r) => !(r.sessionId && sessionRows.some((s) => s.session.id === r.sessionId)));
    return [
      ...sessionRows.map(
        ({ session: s, heldBy }): WorkSummary => ({
          kind: "session",
          id: s.id,
          sessionId: s.id,
          projectId: s.projectId,
          startedBy: s.startedBy,
          purpose: s.purpose,
          workKey: s.workKey,
          scope: s.scope,
          progress: s.progress,
          status: s.status,
          startedAt: s.createdAt,
          ...(heldBy?.length ? { heldBy } : {}),
        }),
      ),
      ...runRows.map(
        (r): WorkSummary => ({
          kind: "automation_run",
          id: r.id,
          sessionId: r.sessionId,
          projectId: r.projectId,
          startedBy: r.startedBy,
          purpose: r.purpose,
          workKey: r.workKey,
          scope: r.scope,
          progress: r.progress,
          status: r.status,
          startedAt: r.startedAt,
        }),
      ),
    ];
  }

  /**
   * Close what a runner that went away without a word (crash, kill, power loss) left open in a
   * session it no longer hosts (§4.2). Turns still `running` end as interrupted by a restart,
   * which cancels their approvals and provider questions and dismisses their inbox items; any
   * other provider request still open is cancelled too, so none of them can keep the session
   * `waiting`. Agent Rishi's deferred `ask_user` questions outlive their turn and stay open.
   * Returns how many turns and requests it closed.
   */
  closeOrphanedTurns(sessionId: string): number {
    const running = this.db
      .select()
      .from(turns)
      .where(and(eq(turns.sessionId, sessionId), eq(turns.status, "running")))
      .orderBy(...turnsOldestFirst)
      .all();
    const ended = new Set(running.map((t) => t.id));
    const requests = this.db
      .select()
      .from(items)
      .where(
        and(
          eq(items.sessionId, sessionId),
          inArray(items.kind, ["approval_request", "user_question"]),
          eq(items.status, "in_progress"),
        ),
      )
      .all()
      .map(rowToItemRecord)
      .filter((r) => !ended.has(r.turnId))
      .filter((r) => !(r.item.kind === "user_question" && r.item.deferred));
    const root = this.find(sessionId)?.session.rootThreadId;
    const isRoot = (t: { threadId: string }) => Number(t.threadId === root);
    const events: NewEvent[] = [
      ...requests.map((r) =>
        agentEventToNewEvent(sessionId, {
          type: "item.completed",
          threadId: r.threadId,
          turnId: r.turnId,
          item: { ...r.item, status: "cancelled" } as Item,
        }),
      ),
      // Child threads first, so the root turn ends last and sets the session's status.
      ...running
        .sort((a, b) => isRoot(a) - isRoot(b))
        .map((t) =>
          agentEventToNewEvent(sessionId, {
            type: "turn.interrupted",
            threadId: t.threadId,
            turnId: t.id,
            reason: "runner_restart",
          }),
        ),
    ];
    if (events.length > 0) this.store.append(events);
    return events.length;
  }

  item(sessionId: string, itemId: string): ItemRecord | undefined {
    const row = this.db
      .select()
      .from(items)
      .where(and(eq(items.sessionId, sessionId), eq(items.id, itemId)))
      .get();
    return row ? rowToItemRecord(row) : undefined;
  }

  /** A page of a thread's items by position (newest page by default). */
  threadPage(sessionId: string, threadId: string, q: ThreadItemsQuery): ThreadItemsPage {
    const base = [eq(items.sessionId, sessionId), eq(items.threadId, threadId)];
    const newestFirst = q.after === undefined;
    const rows = this.db
      .select()
      .from(items)
      .where(
        and(
          ...base,
          q.before !== undefined ? lt(items.position, q.before) : undefined,
          q.after !== undefined ? gt(items.position, q.after) : undefined,
        ),
      )
      .orderBy(newestFirst ? desc(items.position) : asc(items.position))
      .limit(q.limit + 1)
      .all();
    const more = rows.length > q.limit;
    const page = rows.slice(0, q.limit).map(rowToItemRecord);
    if (newestFirst) page.reverse();
    const first = page[0]?.position;
    const last = page.at(-1)?.position;
    const exists = (cond: SQL) =>
      this.db
        .select({ id: items.id })
        .from(items)
        .where(and(...base, cond))
        .limit(1)
        .get() !== undefined;
    return {
      threadId,
      items: page,
      hasMoreBefore: newestFirst ? more : first !== undefined && exists(lt(items.position, first)),
      hasMoreAfter: newestFirst ? last !== undefined && exists(gt(items.position, last)) : more,
    };
  }

  /**
   * How many turns the session has had, subagent turns included. It only grows (a turn's row is
   * written when it starts and kept), so two equal counts mean no turn started in between.
   */
  turnCount(sessionId: string): number {
    const row = this.db
      .select({ n: sql<number>`count(*)` })
      .from(turns)
      .where(eq(turns.sessionId, sessionId))
      .get();
    return row?.n ?? 0;
  }

  /** One of the session's turns, or null when it has none with that id. */
  turn(sessionId: string, turnId: string): Turn | null {
    const row = this.db
      .select()
      .from(turns)
      .where(and(eq(turns.sessionId, sessionId), eq(turns.id, turnId)))
      .get();
    return row ? rowToTurn(row) : null;
  }

  /** The index of the checkpoint written when a turn ended (§9), or null when there is none. */
  turnCheckpoint(sessionId: string, turnId: string): number | null {
    return turnCheckpoint(this.db, sessionId, turnId);
  }

  /** A checkpoint with the commit recorded for it. */
  recordedCheckpoint(at: { sessionId: string; index: number }): RecordedCheckpoint {
    return recordedCheckpoint(this.db, at);
  }

  /** The session's latest own turn that a rollback didn't take out. */
  latestRootTurnId(session: Session): string | null {
    if (!session.rootThreadId) return null;
    if (session.rollbacks?.length) return turnLine(this, session).at(-1) ?? null;
    const row = this.db
      .select({ id: turns.id })
      .from(turns)
      .where(and(eq(turns.sessionId, session.id), eq(turns.threadId, session.rootThreadId)))
      .orderBy(...turnsNewestFirst)
      .limit(1)
      .get();
    return row?.id ?? null;
  }

  /** The ids of the session's root-thread turns, oldest first (by start); turn N is at N - 1. */
  rootTurnIds(session: Session): string[] {
    if (!session.rootThreadId) return [];
    return this.db
      .select({ id: turns.id })
      .from(turns)
      .where(and(eq(turns.sessionId, session.id), eq(turns.threadId, session.rootThreadId)))
      .orderBy(...turnsOldestFirst)
      .all()
      .map((r) => r.id);
  }

  /**
   * Root-thread items of the given kinds, in thread order: all of them, or with `newest` only
   * that many of the latest (still oldest first). Those of rolled-back turns are left out, and
   * with `upTo` (a finished turn) so is what came after it.
   */
  rootItems(session: Session, kinds: Item["kind"][], newest?: number, upTo?: Turn): Item[] {
    if (!session.rootThreadId) return [];
    const line = upTo || session.rollbacks?.length ? turnLine(this, session, upTo) : null;
    const query = this.db
      .select({ data: items.data })
      .from(items)
      .where(
        and(
          eq(items.sessionId, session.id),
          eq(items.threadId, session.rootThreadId),
          inArray(items.kind, kinds),
          line ? inArray(items.turnId, line) : undefined,
        ),
      )
      .orderBy(newest === undefined ? asc(items.position) : desc(items.position));
    const rows = (newest === undefined ? query.all() : query.limit(newest).all()).map(
      (r) => r.data,
    );
    return newest === undefined ? rows : rows.reverse();
  }

  /** Execution metrics (turns, tool calls, active turn duration) for operational caps. */
  executionStats(sessionId: string, nowMs = Date.now(), since: string | null = null) {
    return readSessionExecutionStats(this.db, sessionId, nowMs, since);
  }

  /** `file_edit` tool calls of the session, subagents' included, oldest first (up to `upTo`). */
  fileEdits(session: Pick<Session, "id" | "rollbacks">, upTo?: Turn): FileEditCall[] {
    return readSessionFileEdits(this.db, session, upTo);
  }

  /** Follow-ups of the latest root-thread turn that produced some (§7.5). */
  latestFollowups(session: Session): ItemOf<"followups"> | null {
    if (!session.rootThreadId) return null;
    const row = this.db
      .select()
      .from(items)
      .where(
        and(
          eq(items.sessionId, session.id),
          eq(items.threadId, session.rootThreadId),
          eq(items.kind, "followups"),
        ),
      )
      .orderBy(desc(items.position))
      .limit(1)
      .get();
    return row?.data.kind === "followups" ? row.data : null;
  }
}
