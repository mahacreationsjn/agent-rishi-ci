import type {
  Automation,
  AutomationRun,
  AutonomyLevel,
  Project,
  RunAutomationResponse,
} from "@agent-rishi/contracts";
import { conflict, notFound } from "../errors";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import { lowerAutonomy, revisionOf } from "./approval";
import { factoryOwnsIntake } from "./event-triggers";
import type { AutomationExecutor } from "./executor";
import type { RunStore } from "./runs";
import type { TriageService } from "./triage";

export interface WaitingRunsDeps {
  runs: RunStore;
  sessions: SessionService;
  repo: SessionRepo;
  executor: AutomationExecutor;
  triage: TriageService;
  automation: (id: string) => Automation | undefined;
  project: (id: string | null) => Project | undefined;
  targets: (automation: Automation, project: Project) => boolean;
  /** On and not paused in that project. */
  active: (automation: Automation, project: Project) => boolean;
  firesOnItsOwn: (project: Project) => boolean;
  /** The permission level a run's session gets in that project now. */
  autonomy: (automation: Automation, project: Project) => AutonomyLevel;
  admitted: (response: RunAutomationResponse, automation: Automation) => void;
  /** A cancelled run no longer tracks this session. */
  dropped: (sessionId: string) => void;
  now: () => Date;
}

/** Automation runs that wait: behind other work, or for a budget. */
export class WaitingRuns {
  constructor(private readonly deps: WaitingRunsDeps) {}

  /** Start those that may go now, as their automation is now; cancel what no longer holds. */
  async release(): Promise<void> {
    const { runs, executor, sessions } = this.deps;
    for (const run of runs.pendingAdmission()) {
      if (executor.managed.isAdmitting(run.id) || sessions.isRecovering(run.sessionId ?? undefined))
        continue;
      const project = this.deps.project(run.projectId);
      if (project?.archivedAt) continue;
      const automation = this.deps.automation(run.automationId);
      if (!project || !automation || !this.stillHolds(run, automation, project)) {
        await this.cancelPending(run);
        continue;
      }
      if (run.triggeredBy !== "manual") this.capQueued(run, automation, project);
      this.deps.admitted(await executor.managed.admit(run), automation);
    }
    await this.deps.triage.releaseHeldStarts();
  }

  async cancel(runId: string, projectId: string): Promise<void> {
    const { runs, executor, sessions } = this.deps;
    const run = runs.get(runId);
    if (run.projectId !== projectId)
      throw notFound(`No automation run ${runId}`, "automation_run_not_found");
    if (
      (run.status !== "queued" && run.status !== "held") ||
      executor.managed.isAdmitting(run.id)
    ) {
      throw conflict("Only waiting runs can be cancelled", "not_queued");
    }
    if (run.intent) return this.cancelPending(run);
    runs.save({ ...run, status: "cancelled", finishedAt: this.deps.now().toISOString() });
    if (run.sessionId) {
      this.deps.dropped(run.sessionId);
      await sessions.stop(run.sessionId);
    }
  }

  /** Whether a waiting run is still what its automation does, and would do here on its own. */
  private stillHolds(run: AutomationRun, automation: Automation, project: Project): boolean {
    if (!this.deps.targets(automation, project)) return false;
    const queuedByHand = run.triggeredBy === "manual" && run.status === "queued";
    if (!queuedByHand && !this.deps.active(automation, project)) return false;
    const planned = run.intent?.definition;
    if (planned !== undefined && planned !== revisionOf(automation)) return false;
    if (run.triggeredBy === "manual") return true;
    if (!this.deps.firesOnItsOwn(project)) return false;
    const event = automation.trigger.type === "event" ? automation.trigger.event : null;
    return run.triggeredBy !== "event" || !factoryOwnsIntake(automation, event, project);
  }

  /** Lower the level of a queued session, when its automation or project may do less by now. */
  private capQueued(run: AutomationRun, automation: Automation, project: Project): void {
    const session = this.deps.repo.forAutomationRun(run.id);
    if (session?.status !== "queued") return;
    const autonomy = lowerAutonomy(session.autonomy, this.deps.autonomy(automation, project));
    if (autonomy === session.autonomy) return;
    this.deps.repo.update(session.id, (s) => ({ ...s, autonomy }));
  }

  private async cancelPending(run: AutomationRun): Promise<void> {
    if (run.intent?.kind === "start") {
      const session = this.deps.repo.forAutomationRun(run.id);
      if (session?.status === "queued") await this.deps.sessions.stop(session.id);
    }
    if (run.intent) this.deps.sessions.cancelAutomationMessage(run.id);
    this.deps.runs.save({
      ...run,
      status: "cancelled",
      intent: null,
      finishedAt: this.deps.now().toISOString(),
    });
  }
}
