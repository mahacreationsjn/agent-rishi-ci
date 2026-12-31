import type { BudgetTarget, Session } from "@agent-rishi/contracts";
import { inArchivedProject } from "../sessions/archived-project";
import { isArchivedRoleSession } from "../sessions/archived-role";
import { sessionBudgetTarget } from "../sessions/claims";
import type { HeldByBudget } from "./budgets";

const DEFAULT_META: StoredStartMeta = {
  workspaceMode: "worktree",
  workspaceFallback: null,
  forced: null,
  queuedBehind: [],
};

import { errorMessage } from "../errors";
import type { ProjectService } from "../projects/project-service";
import { type RunnerDeps, runnerForSession } from "../runner-port";
import type { Outbox } from "../sessions/outbox";
import type { SessionRepo, StoredStartMeta } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import { summarizeHeldWork } from "./budgets";

const FLUSHABLE = new Set(["idle", "interrupted", "failed", "stopped", "completed"]);

export interface BudgetReleaseDeps extends RunnerDeps {
  repo: SessionRepo;
  outbox: Outbox;
  projects: ProjectService;
  sessions: Pick<SessionService, "budgetHolds" | "isClaimed" | "releaseHeldStart" | "flushOutbox">;
  /** Role-owned starts must still be the role's current session when released. */
  releaseRoleStart?: (session: Session) => Promise<void>;
  releaseRoleReplacements?: () => Promise<void>;
  releaseAutomations?: () => Promise<void>;
  heldVideoJobs?: () => Iterable<{ heldBy?: NonNullable<StoredStartMeta["pending"]>["heldBy"] }>;
  /** Updates `InboxItem.budget.held` after starts/messages/compactions are held or released. */
  syncHeldSummaries?: () => void;
  /** Called whenever a release sweep runs so budget-deferred newest-model checks re-run. */
  onWake?: () => void;
  log?: (message: string) => void;
}

type SweepCandidate =
  | {
      kind: "start";
      orderKey: number;
      createdAt: string;
      session: Session;
      meta: StoredStartMeta | null;
    }
  | { kind: "outbox"; orderKey: number; createdAt: string; session: Session; messageId: string };

/**
 * Releases held work (starts, queued messages, held compactions) in persisted global order once
 * its budgets allow it (§8, F10b), and keeps held-work summaries synchronized.
 */
export class BudgetRelease {
  private wakeAgain = false;
  private stopped = false;
  private activePromise: Promise<void> | null = null;

  constructor(private readonly deps: BudgetReleaseDeps) {}

  /** Stop scheduling new sweeps and wait for any in-flight sweep to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.wakeAgain = false;
    while (this.activePromise) {
      await this.activePromise.catch(() => undefined);
    }
  }

  /** Held starts, messages and compactions grouped per budget and per run session. */
  heldByBudget(): Map<string, HeldByBudget> {
    const items: Array<{
      kind: "start" | "message" | "compact" | "video";
      heldBy: NonNullable<StoredStartMeta["pending"]>["heldBy"];
    }> = [];
    for (const { session, meta } of this.deps.repo.queuedWithMeta()) {
      if (session.status !== "queued" || !meta?.pending?.heldBy?.length) continue;
      items.push({ kind: "start", heldBy: meta.pending.heldBy });
    }
    for (const msg of this.deps.outbox.listAll()) {
      if (!msg.heldBy?.length) continue;
      items.push({ kind: msg.kind === "compact" ? "compact" : "message", heldBy: msg.heldBy });
    }
    for (const video of this.deps.heldVideoJobs?.() ?? []) {
      items.push({ kind: "video", heldBy: video.heldBy });
    }
    return summarizeHeldWork(items);
  }

  /** Trigger a coalesced release sweep. Safe to call synchronously from any state change. */
  wake(): void {
    if (this.stopped) return;
    try {
      this.deps.onWake?.();
    } catch (error) {
      this.failed("newest model", error);
    }
    if (this.activePromise) {
      this.wakeAgain = true;
      return;
    }
    this.activePromise = this.runLoop();
  }

  /** Run a release sweep and resolve once no further wake is pending. */
  async drain(): Promise<void> {
    if (this.stopped) return;
    this.wake();
    while (this.activePromise) {
      await this.activePromise;
    }
  }

  /**
   * Run one pass releasing eligible held starts and outbox heads in persisted `orderKey` order.
   * Nobody waits for it, so a step that fails is logged and the others still run.
   */
  async sweep(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.deps.releaseRoleReplacements?.();
    } catch (error) {
      this.failed("role replacements", error);
    }
    const candidates: SweepCandidate[] = [];

    for (const { session, meta } of this.deps.repo.queuedWithMeta()) {
      const pending = meta?.pending;
      if (
        pending?.factoryOwned ||
        pending?.automationOwned ||
        pending?.uncertain ||
        this.deps.sessions.isClaimed(session.id)
      ) {
        continue;
      }
      if (inArchivedProject(this.deps.projects, session)) continue;
      const pureConflictWait =
        !pending?.heldBy?.length &&
        (Boolean(pending?.conflictWait) || (meta?.queuedBehind.length ?? 0) > 0);
      if (pureConflictWait) continue;
      candidates.push({
        kind: "start",
        orderKey: pending?.orderKey ?? Date.parse(session.createdAt),
        createdAt: session.createdAt,
        session,
        meta,
      });
    }

    const seenSessions = new Set<string>();
    for (const msg of this.deps.outbox.listAll()) {
      if (seenSessions.has(msg.sessionId)) continue;
      seenSessions.add(msg.sessionId);
      const head = this.deps.outbox.peek(msg.sessionId);
      if (
        !head ||
        (head.from === "factory" && head.input.factoryIntent) ||
        (head.from === "automation" && head.input.automationIntent) ||
        this.deps.outbox.isInFlight(head.id) ||
        head.uncertain
      ) {
        continue;
      }
      const session = this.deps.repo.find(msg.sessionId)?.session;
      if (!session || isArchivedRoleSession(session)) continue;
      if (inArchivedProject(this.deps.projects, session)) continue;
      if (session.status === "running" || session.status === "waiting") {
        if (head.heldBy?.length && !head.input.budgetSourceSessionId) {
          const holds = this.budgetHolds(sessionBudgetTarget(session));
          if (holds.length === 0) {
            this.deps.outbox.setHold(session.id, head.id, { heldBy: null, uncertain: false });
          } else {
            this.deps.outbox.setHold(session.id, head.id, { heldBy: holds, uncertain: false });
          }
        }
        continue;
      }
      if (!FLUSHABLE.has(session.status)) continue;
      if (this.deps.sessions.isClaimed(session.id)) continue;
      candidates.push({
        kind: "outbox",
        orderKey: head.orderKey ?? Date.parse(head.createdAt),
        createdAt: head.createdAt,
        session,
        messageId: head.id,
      });
    }

    candidates.sort((a, b) => a.orderKey - b.orderKey || a.createdAt.localeCompare(b.createdAt));

    for (const c of candidates) {
      try {
        const runner = runnerForSession(this.deps, c.session.id);
        if (c.kind === "start") {
          if (c.meta?.pending?.roleOwned) {
            if (runner.isConnected()) await this.deps.releaseRoleStart?.(c.session);
            continue;
          }
          if (!runner.isConnected()) {
            if (c.meta?.pending?.heldBy?.length && !c.meta.pending.routable) {
              const holds = this.budgetHolds(sessionBudgetTarget(c.session, c.session.id));
              if (holds.length === 0) {
                this.clearStartHoldWhileDisconnected(c.session.id, c.meta);
              }
            }
            continue;
          }
          await this.deps.sessions.releaseHeldStart(c.session);
          continue;
        }
        if (!runner.isConnected()) {
          const head = this.deps.outbox.peek(c.session.id);
          if (head?.id === c.messageId && head.heldBy?.length) {
            const holds = this.budgetHolds(sessionBudgetTarget(c.session));
            if (holds.length === 0) {
              this.deps.outbox.setHold(c.session.id, head.id, { heldBy: null, uncertain: false });
            }
          }
          continue;
        }
        await this.deps.sessions.flushOutbox(c.session.id);
      } catch (error) {
        this.failed(`${c.kind} of session ${c.session.id}`, error);
      }
    }

    try {
      await this.deps.releaseAutomations?.();
    } catch (error) {
      this.failed("automations", error);
    }
    this.deps.syncHeldSummaries?.();
  }

  private failed(what: string, error: unknown): void {
    this.deps.log?.(`budget release: ${what}: ${errorMessage(error)}`);
  }

  private budgetHolds(target: BudgetTarget) {
    return this.deps.sessions.budgetHolds(target);
  }

  private clearStartHoldWhileDisconnected(sessionId: string, meta: StoredStartMeta): void {
    this.deps.repo.setStartMeta(sessionId, (m) => {
      const base = m ?? meta ?? DEFAULT_META;
      const pending = base.pending;
      if (!pending?.heldBy?.length) return base;
      const { heldBy: _drop, ...rest } = pending;
      return { ...base, pending: rest };
    });
  }

  private async runLoop(): Promise<void> {
    try {
      do {
        this.wakeAgain = false;
        if (this.stopped) break;
        await this.sweep();
      } while (this.wakeAgain && !this.stopped);
    } catch (error) {
      this.failed("sweep", error);
    } finally {
      this.activePromise = null;
    }
  }
}
