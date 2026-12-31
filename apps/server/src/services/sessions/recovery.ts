import type { ProviderInfo, Session } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { type RunnerDeps, type RunnerPort, runnerForSession } from "../runner-port";
import { lastCompaction } from "./compact";
import type { SessionLauncher } from "./launcher";
import type { Outbox } from "./outbox";
import { isTurnRunningError } from "./outbox-holds";
import { awaitNextMessage, reconcileOperation } from "./reconcile";
import type { SessionRepo } from "./repo";
import type { SessionService } from "./session-service";

/** The message sent to an agent whose turn was cut off by a restart (§4.2). */
export const RESTART_CONTINUE_MESSAGE =
  "You were interrupted by an Agent Rishi restart; continue where you left off.";

export interface RecoveryDeps extends RunnerDeps {
  repo: SessionRepo;
  sessions: SessionService;
  launcher: SessionLauncher;
  outbox?: Outbox;
  /** Wakes `BudgetRelease` once reconnection reconciliation & outbox release finish. */
  onReleaseDue?: () => void;
  /**
   * After recovery: hide the provider conversations a crash or kill left in a provider's own
   * apps, skipping sessions given to `skip` (`ProviderHistoryService.sweep`).
   */
  sweepVendorHistory?: (
    runner: RunnerPort,
    skip: (sessionId: string) => boolean,
  ) => Promise<{ hidden: string[]; failed: number }>;
  log?: (message: string) => void;
}

/** Why a session fails that was still preparing its workspace when Agent Rishi stopped. */
export const CUT_OFF_START =
  "Agent Rishi restarted while this session was starting, so its agent never began";

const CUT_OFF = ["running", "waiting", "interrupted"] as const;
const isCutOff = (status: string) => (CUT_OFF as readonly string[]).includes(status);

/** Sessions found cut off during recovery on one runner. */
export interface RecoverySummary {
  resumed: string[];
  interrupted: string[];
}

/**
 * After a runner (re)connects: resume its sessions whose turn was cut off by a runner drain,
 * restart or crash, with an automatic "continue" message (not when that turn was a compaction:
 * those go idle), and deliver messages that were queued before a server restart. Idle sessions
 * are resumed lazily on their next message.
 * Only sessions that runner hosts (`sessions.runnerId`, else the home runner) are touched.
 */
export class SessionRecovery {
  private readonly running = new Map<string, Promise<void>>();
  /** The vendor-history sweep in progress (or queued) for each runner. */
  private readonly sweeping = new Map<string, Promise<void>>();
  /** Summary of the most recent recovery run per runner key. */
  private readonly summaries = new Map<string, RecoverySummary>();

  constructor(private readonly deps: RecoveryDeps) {}

  /** Summary of sessions resumed or interrupted during the latest recovery on `runnerId`. */
  lastSummary(runnerId?: string): RecoverySummary | undefined {
    return this.summaries.get(runnerId ?? "");
  }

  /**
   * Called when a current runner is connected and configured; `runnerId` is its journal id
   * (omitted: the home runner). Resolves once recovery is done; the sweep that follows runs on
   * its own, so it never holds recovery up, and a runner that reconnects meanwhile is recovered
   * again rather than waiting on it. Never throws.
   */
  onRunnerReady(runnerId?: string): Promise<void> {
    const key = runnerId ?? "";
    let running = this.running.get(key);
    if (!running) {
      const runner =
        runnerId && this.deps.runners ? this.deps.runners.forRunnerId(runnerId) : this.deps.runner;
      const ready = this.deps.sessions.beginRecovery?.(runner) ?? (() => {});
      running = this.recover(runner, key, ready)
        .catch((error: unknown) => this.deps.log?.(`recovery: ${errorMessage(error)}`))
        .finally(() => {
          ready();
          this.running.delete(key);
        });
      this.running.set(key, running);
    }
    return running;
  }

  private async recover(runner: RunnerPort, key: string, ready: () => void): Promise<void> {
    const { repo, sessions } = this.deps;
    const onThisRunner = (id: string) => runnerForSession(this.deps, id) === runner;
    if (this.deps.outbox) {
      for (const { session } of repo.sessionsWithDispatchedOp()) {
        if (!onThisRunner(session.id) || sessions.launching.has(session.id)) continue;
        await reconcileOperation(
          { repo, outbox: this.deps.outbox, log: this.deps.log },
          session.id,
          runner,
        ).catch(() => undefined);
      }
    }
    this.settleOldStarts(onThisRunner);
    const preparing = repo
      .list({ status: ["starting"] })
      .filter((s) => !s.archivedAt && !sessions.launching.has(s.id) && onThisRunner(s.id))
      .map((s) => s.id);
    // Only sessions that were cut off before this runner was ready. A session started on it
    // meanwhile can turn `running` while `runner.status` is in flight (its first events can
    // arrive in the same read as the reply) and must not be mistaken for a cut-off one.
    const candidates = repo
      .list({ status: [...CUT_OFF] })
      .filter((s) => !s.archivedAt)
      .filter((s) => !sessions.launching.has(s.id) && onThisRunner(s.id))
      .map((s) => s.id);
    // Still cut off: not being started, and no message, Retry or queued delivery on its way.
    const stillCutOff = (id: string) => {
      const session = repo.find(id)?.session;
      return (
        !!session &&
        isCutOff(session.status) &&
        !sessions.launching.has(id) &&
        !sessions.isDelivering(id)
      );
    };
    const summary: RecoverySummary = { resumed: [], interrupted: [] };
    this.summaries.set(key, summary);
    let hosted = await this.hostedSessions(runner);
    if (!hosted) return;
    await this.stopEnded(runner, hosted);
    for (const id of preparing) {
      if (hosted.has(id) || sessions.launching.has(id)) continue;
      if (repo.find(id)?.session.status !== "starting") continue;
      this.deps.launcher.fail(id, "start", new Error(CUT_OFF_START));
      summary.interrupted.push(id);
    }
    for (const id of candidates) {
      if (!stillCutOff(id)) continue;
      // Resuming the candidates before this one took a while, and the session may have come
      // back by another path meanwhile: ask the runner again what it hosts now.
      hosted ??= await this.hostedSessions(runner);
      if (!hosted) return;
      if (hosted.has(id) || !stillCutOff(id)) continue;
      // A runner that died without a word left its turns and approvals open: close them
      // first, so a dead approval can't keep the resumed session waiting.
      repo.closeOrphanedTurns(id);
      const session = repo.find(id)?.session;
      if (!session || !isCutOff(session.status)) continue;
      if (lastCompaction(repo, session)) {
        this.settleCompaction(session);
        continue;
      }
      const outcome = await this.resume(session, runner.providers());
      if (outcome === "resumed") summary.resumed.push(id);
      else if (outcome === "interrupted") summary.interrupted.push(id);
      hosted = undefined;
    }

    ready();
    sessions.releaseOutboxes(onThisRunner);
    for (const id of sessions.sessionsWithQueuedMessages().filter(onThisRunner)) {
      await sessions.flushOutbox(id).catch(() => undefined);
    }
    this.deps.onReleaseDue?.();

    // Sessions resumed above are mid-turn again (and hosted): the sweep leaves them alone.
    this.sweepAfterRecovery(key, runner);
  }

  /**
   * The orchestrator and PMs that an earlier version left waiting for good after a restart: their
   * lost start only opened them (their messages are kept in the queue), so the next one does.
   */
  private settleOldStarts(onThisRunner: (id: string) => boolean): void {
    const { repo } = this.deps;
    for (const session of repo.list({ status: ["queued"] })) {
      if (session.role === "agent" || session.archivedAt || !onThisRunner(session.id)) continue;
      const pending = repo.find(session.id)?.startMeta?.pending;
      if (pending?.uncertain && !pending.input) awaitNextMessage(repo, session.id);
    }
  }

  /**
   * Hide what a crash left in providers' own apps, without anyone waiting on it. One sweep per
   * runner at a time: a reconnect's sweep runs after the one in progress, with its own view of
   * which sessions to leave alone.
   */
  private sweepAfterRecovery(key: string, runner: RunnerPort): void {
    const sweepVendorHistory = this.deps.sweepVendorHistory;
    if (!sweepVendorHistory) return;
    const { sessions } = this.deps;
    const before = this.sweeping.get(key) ?? Promise.resolve();
    const sweep = before.then(async () => {
      const swept = await sweepVendorHistory(
        runner,
        (id) => sessions.launching.has(id) || sessions.isDelivering(id),
      ).catch(() => undefined);
      if (swept?.hidden.length || swept?.failed) {
        this.deps.log?.(
          `recovery: hid ${swept.hidden.length} conversations a restart left in a provider's app` +
            (swept.failed ? ` (${swept.failed} failed)` : ""),
        );
      }
    });
    this.sweeping.set(key, sweep);
    void sweep.finally(() => {
      if (this.sweeping.get(key) === sweep) this.sweeping.delete(key);
    });
  }

  /** Stop what was stopped, finished or archived while the runner couldn't be told. */
  private async stopEnded(runner: RunnerPort, hosted: Set<string>): Promise<void> {
    const { repo, sessions } = this.deps;
    await Promise.all(
      [...hosted].map(async (sessionId) => {
        const session = repo.find(sessionId)?.session;
        if (!session || sessions.launching.has(sessionId) || sessions.isDelivering(sessionId))
          return;
        const ended = session.status === "stopped" || session.status === "completed";
        if (!ended && !session.archivedAt) return;
        this.deps.log?.(`recovery: stopping session ${sessionId}, which ended meanwhile`);
        await runner
          .request({ name: "session.stop", sessionId }, 15_000)
          .then(() => hosted.delete(sessionId))
          .catch(() => undefined);
      }),
    );
  }

  /** The sessions the runner hosts right now; undefined (and logged) when it can't say. */
  private async hostedSessions(runner: RunnerPort): Promise<Set<string> | undefined> {
    try {
      const status = await runner.request({ name: "runner.status" }, 10_000);
      return new Set(status.sessions.map((s) => s.sessionId));
    } catch (error) {
      this.deps.log?.(`recovery: runner status failed: ${errorMessage(error)}`);
      return undefined;
    }
  }

  /**
   * The turn cut off was a compaction ("Compact now", or the factory's before a scout round):
   * there is no task to continue, and "continue where you left off" would re-run the finished
   * one before it. The session goes idle, as after a failed compaction; compacting again is up
   * to the user, and messages queued behind it (a round's brief) are delivered next.
   */
  private settleCompaction(session: Session): void {
    this.deps.log?.(`recovery: session ${session.id} was cut off while compacting; left idle`);
    this.deps.repo.update(session.id, (s) => (isCutOff(s.status) ? { ...s, status: "idle" } : s));
  }

  private async resume(
    session: Session,
    providers: ProviderInfo[],
  ): Promise<"resumed" | "interrupted" | "skipped"> {
    const provider = providers.find((p) => p.id === session.provider);
    if (!session.resumeToken || !provider?.capabilities.resume) {
      this.deps.launcher.fail(
        session.id,
        "restart",
        new Error("The session was cut off by a restart and cannot be resumed"),
      );
      return "interrupted";
    }
    try {
      this.deps.log?.(`recovery: resuming session ${session.id}`);
      await this.deps.sessions.continueAfterRestart(session.id, RESTART_CONTINUE_MESSAGE);
      return "resumed";
    } catch (error) {
      // A turn is running: the session came back by another path, so there is nothing to resume.
      if (isTurnRunningError(error)) {
        this.deps.log?.(`recovery: session ${session.id} already has a turn running`);
        return "skipped";
      }
      this.deps.launcher.fail(session.id, "restart", error);
      return "interrupted";
    }
  }
}
