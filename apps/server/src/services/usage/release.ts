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

import { isFactorySession } from "../factory/starter";
import type { ProjectService } from "../projects/project-service";
import { type RunnerDeps, runnerForSession } from "../runner-port";
import type { Outbox } from "../sessions/outbox";
import type { SessionRepo, StoredStartMeta } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import { summarizeHeldWork } from "./budgets";

export type FactoryAdmitDecision = "admit" | "defer" | "drop";

export interface FactoryAdmission {
  admitStart(session: Session): Promise<FactoryAdmitDecision> | FactoryAdmitDecision;
  admitMessage(
    session: Session,
    messageId: string,
  ): Promise<FactoryAdmitDecision> | FactoryAdmitDecision;
  onReleased?(): void;
}

const FLUSHABLE = new Set(["idle", "interrupted", "failed", "stopped", "completed"]);

export interface BudgetReleaseDeps extends RunnerDeps {
  repo: SessionRepo;
  outbox: Outbox;
  projects: ProjectService;
  sessions: Pick<SessionService, "budgetHolds" | "isClaimed" | "releaseHeldStart" | "flushOutbox">;
  /** Updates `InboxItem.budget.held` after starts/messages/compactions are held or released. */
  syncHeldSummaries?: () => void;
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
  private factoryAdmission: FactoryAdmission | undefined;

  constructor(private readonly deps: BudgetReleaseDeps) {}

  /** Wire factory admission checks before releasing held factory work (§8, F10b2). */
  setFactoryAdmission(admission: FactoryAdmission | undefined): void {
    this.factoryAdmission = admission;
  }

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
      kind: "start" | "message" | "compact";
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
    return summarizeHeldWork(items);
  }

  /** Trigger a coalesced release sweep. Safe to call synchronously from any state change. */
  wake(): void {
    if (this.stopped) return;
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

  /** Run one pass releasing eligible held starts and outbox heads in persisted `orderKey` order. */
  async sweep(): Promise<void> {
    if (this.stopped) return;
    const candidates: SweepCandidate[] = [];

    for (const { session, meta } of this.deps.repo.queuedWithMeta()) {
      const pending = meta?.pending;
      if (pending?.uncertain || this.deps.sessions.isClaimed(session.id)) continue;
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
      if (!head || this.deps.outbox.isInFlight(head.id) || head.uncertain) continue;
      const session = this.deps.repo.find(msg.sessionId)?.session;
      if (!session || isArchivedRoleSession(session)) continue;
      if (inArchivedProject(this.deps.projects, session)) continue;
      if (session.status === "running" || session.status === "waiting") {
        if (head.heldBy?.length) {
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

    let releasedAny = false;
    for (const c of candidates) {
      const runner = runnerForSession(this.deps, c.session.id);
      if (c.kind === "start") {
        if (!runner.isConnected()) {
          if (
            c.meta?.pending?.heldBy?.length &&
            !c.meta.pending.routable &&
            !isFactorySession(c.session)
          ) {
            const holds = this.budgetHolds(sessionBudgetTarget(c.session, c.session.id));
            if (holds.length === 0) {
              this.clearStartHoldWhileDisconnected(c.session.id, c.meta);
            }
          }
          continue;
        }
        if (isFactorySession(c.session) && this.factoryAdmission) {
          const holds = this.budgetHolds(sessionBudgetTarget(c.session, c.session.id));
          if (holds.length > 0) {
            if (c.meta) this.updateStartHold(c.session.id, c.meta, holds);
            continue;
          }
          const decision = await this.factoryAdmission.admitStart(c.session);
          if (decision === "drop") {
            this.withdrawHeldStart(c.session.id, c.meta);
            releasedAny = true;
            continue;
          }
          if (decision === "defer") {
            if (c.meta?.pending?.heldBy?.length) {
              this.clearStartHoldWhileDisconnected(c.session.id, c.meta);
            }
            continue;
          }
        }
        releasedAny = true;
        await this.deps.sessions.releaseHeldStart(c.session);
        continue;
      }
      if (!runner.isConnected()) {
        const head = this.deps.outbox.peek(c.session.id);
        if (head?.id === c.messageId && head.heldBy?.length && head.from !== "factory") {
          const holds = this.budgetHolds(sessionBudgetTarget(c.session));
          if (holds.length === 0) {
            this.deps.outbox.setHold(c.session.id, head.id, { heldBy: null, uncertain: false });
          }
        }
        continue;
      }
      const head = this.deps.outbox.peek(c.session.id);
      if (head?.id === c.messageId && head.from === "factory" && this.factoryAdmission) {
        const holds = this.budgetHolds(sessionBudgetTarget(c.session));
        if (holds.length > 0) {
          this.deps.outbox.setHold(c.session.id, head.id, { heldBy: holds, uncertain: false });
          continue;
        }
        const decision = await this.factoryAdmission.admitMessage(c.session, head.id);
        if (decision === "drop") {
          this.deps.outbox.remove(head, "dropped");
          releasedAny = true;
          continue;
        }
        if (decision === "defer") {
          if (head.heldBy?.length) {
            this.deps.outbox.setHold(c.session.id, head.id, { heldBy: null, uncertain: false });
          }
          continue;
        }
      }
      releasedAny = true;
      await this.deps.sessions.flushOutbox(c.session.id);
    }

    this.deps.syncHeldSummaries?.();
    if (releasedAny) this.factoryAdmission?.onReleased?.();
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

  private updateStartHold(
    sessionId: string,
    meta: StoredStartMeta,
    heldBy: NonNullable<NonNullable<StoredStartMeta["pending"]>["heldBy"]>,
  ): void {
    this.deps.repo.setStartMeta(sessionId, (m) => {
      const base = m ?? meta ?? DEFAULT_META;
      if (!base.pending) return base;
      return { ...base, pending: { ...base.pending, heldBy } };
    });
  }

  private withdrawHeldStart(sessionId: string, meta: StoredStartMeta | null): void {
    this.deps.repo.setStartMeta(sessionId, (m) => ({
      ...(m ?? meta ?? DEFAULT_META),
      pending: null,
    }));
    this.deps.repo.update(sessionId, (s) =>
      s.status === "queued" ? { ...s, status: "stopped", endedAt: new Date().toISOString() } : s,
    );
  }

  private async runLoop(): Promise<void> {
    try {
      do {
        this.wakeAgain = false;
        if (this.stopped) break;
        await this.sweep();
      } while (this.wakeAgain && !this.stopped);
    } finally {
      this.activePromise = null;
    }
  }
}
