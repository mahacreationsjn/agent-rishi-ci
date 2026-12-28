import { join } from "node:path";
import type {
  Automation,
  AutomationListItem,
  AutomationListResponse,
  AutomationState,
  AutomationTestRunRequest,
  AutomationTestRunResponse,
  Project,
  RawEventEnvelope,
  RunAutomationRequest,
  RunAutomationResponse,
  ScheduledRun,
} from "@agent-rishi/contracts";
import type { Db } from "../../db/client";
import type { EventStore } from "../../events/store";
import type { SettingsStore } from "../../settings-store";
import { errorMessage, notFound } from "../errors";
import type { InboxService } from "../inbox-service";
import type { OrchestrationService } from "../orchestration/orchestration-service";
import type { AutomationPort } from "../orchestration/ports";
import type { ProjectService } from "../projects/project-service";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import { assertSeen, revisionOf, runAutonomy } from "./approval";
import type { TriageGithub } from "./author-trust";
import { automationTimezone, effectiveTimezone } from "./cron";
import { AutomationDefinitions } from "./definitions";
import { EventRuns } from "./event-runs";
import { AutomationExecutor, type FireRequest } from "./executor";
import { withHygieneReport } from "./hygiene-report";
import { baseVars, type TemplateVars } from "./prompt";
import { lastTurnStatus, RunStore } from "./runs";
import { ScheduleStore } from "./schedule-store";
import { CronScheduler, type SchedulePair } from "./scheduler";
import { AutomationSources, type AutomationSourcesDeps } from "./sources";
import { simulateAutomationRun } from "./test-run";
import { TriageService } from "./triage";
import { WaitingRuns } from "./waiting-runs";

export interface AutomationServiceDeps {
  db: Db;
  store: EventStore;
  settings: SettingsStore;
  projects: ProjectService;
  sessions: SessionService;
  repo: SessionRepo;
  inbox: InboxService;
  /** Resolved lazily: orchestration is created after this service. */
  orchestration: () => OrchestrationService;
  /** Issue authors and the account Agent Rishi uses on GitHub, for triage's trust check. */
  github: TriageGithub;
  /** Whether the factory takes an issue on by itself (`TriageDeps`). */
  factoryTakes?: (project: Project, issueNumber: number) => boolean;
  /** `~/.agent-rishi` (global automation files live in `automations/`). */
  home: string;
  templatesDir?: string;
  editionTemplates?: AutomationSourcesDeps["editionTemplates"];
  /** Clock (tests). */
  now?: () => Date;
  scheduler?: { graceMs?: number; maxWaitMs?: number };
  rescanMs?: number;
  /** Downloads for imports from a link (tests script it); public addresses only otherwise. */
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

const DEFINITION_EVENTS = new Set([
  "automation.saved",
  "automation.deleted",
  "project.created",
  "project.updated",
  "project.archived",
  "settings.updated",
]);

/**
 * Automations (§10): definitions from files and the database, the cron scheduler, event
 * triggers, guards and runs, issue triage, and the `AutomationPort` the PM's scheduling tools
 * and the status digest use (§8.4). Everything is off by default.
 */
export class AutomationService implements AutomationPort {
  readonly runs: RunStore;
  readonly schedules: ScheduleStore;
  readonly sources: AutomationSources;
  readonly definitions: AutomationDefinitions;
  readonly triage: TriageService;
  readonly executor: AutomationExecutor;
  readonly scheduler: CronScheduler;
  private readonly waiting: WaitingRuns;
  private readonly events: EventRuns;
  /** Session id -> the active run that tracks it. */
  private readonly sessionRuns = new Map<string, string>();
  /** The pauses the PMs set (`<automation>\n<project>`). */
  private readonly pmPauses = new Set<string>();
  private unsubscribe: (() => void) | undefined;
  private readonly now: () => Date;

  constructor(private readonly deps: AutomationServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.runs = new RunStore(deps.db, deps.store);
    // Scheduler state is operational, but live views still need to hear about changes.
    this.schedules = new ScheduleStore(deps.db, (change) =>
      deps.store.append([{ type: "automation.updated", sessionId: null, payload: change }]),
    );
    this.sources = new AutomationSources({
      db: deps.db,
      store: deps.store,
      projects: deps.projects,
      inbox: deps.inbox,
      schedules: this.schedules,
      globalDir: join(deps.home, "automations"),
      templatesDir: deps.templatesDir,
      editionTemplates: deps.editionTemplates,
      rescanMs: deps.rescanMs,
      log: deps.log,
    });
    this.definitions = new AutomationDefinitions({
      db: deps.db,
      store: deps.store,
      projects: deps.projects,
      sources: this.sources,
      schedules: this.schedules,
      fetch: deps.fetch,
    });
    this.triage = new TriageService({
      db: deps.db,
      inbox: deps.inbox,
      sessions: deps.sessions,
      repo: deps.repo,
      projects: deps.projects,
      orchestration: deps.orchestration,
      github: deps.github,
      factoryTakes: deps.factoryTakes,
      triageAutomation: (projectId, opts) => this.triageAutomation(projectId, opts),
      sessionAutonomy: (automation, project) => this.runAutonomy(automation, project),
      reported: (projectId, issueNumber, decision) =>
        this.executor.completeTriage(projectId, issueNumber, decision),
    });
    this.executor = new AutomationExecutor({
      runs: this.runs,
      sessions: deps.sessions,
      repo: deps.repo,
      orchestration: deps.orchestration,
      triage: this.triage,
      lastTurnStatus: (session) => lastTurnStatus(deps.db, session),
      now: this.now,
      log: deps.log,
    });
    const project = (id: string | null) => deps.projects.list().find((p) => p.id === id);
    this.waiting = new WaitingRuns({
      ...deps,
      runs: this.runs,
      executor: this.executor,
      triage: this.triage,
      automation: (id) => this.definitions.find(id),
      project,
      targets: (a, p) => this.targets(a).some((t) => t.id === p.id),
      active: (a, p) => this.active(a, p),
      firesOnItsOwn: (p) => this.firesOnItsOwn(p),
      autonomy: (a, p) => this.runAutonomy(a, p) ?? this.defaultAutonomy(p),
      admitted: (response, a) => this.track(response, a),
      dropped: (sessionId) => this.sessionRuns.delete(sessionId),
      now: this.now,
    });
    this.events = new EventRuns({
      automations: () => this.definitions.all(),
      projects: () => deps.projects.list(),
      session: (id) => deps.repo.find(id)?.session,
      fires: (a, p) =>
        this.targets(a).some((t) => t.id === p.id) && this.active(a, p) && this.firesOnItsOwn(p),
      request: (a, p, event) => this.fireRequest(a, p, "event", event.vars),
      fire: (req) => this.fire(req),
      executor: this.executor,
      triage: this.triage,
      log: deps.log,
    });
    this.scheduler = new CronScheduler({
      store: this.schedules,
      pairs: () => this.pairs(),
      fire: (pair, triggeredBy, at) =>
        this.fire({
          ...this.fireRequest(pair.automation, pair.project, triggeredBy),
          occurrence: `cron:${at}`,
        }),
      skipped: (pair) => this.recordPmSkip(pair),
      now: this.now,
      ...deps.scheduler,
      log: deps.log,
    });
  }

  start(): void {
    this.sources.start();
    for (const run of this.runs.activeWithSession()) {
      // Triage runs follow report_triage, not the PM session they were sent to.
      if (
        run.intent ||
        (this.definitions.find(run.automationId)?.action.type !== "start_session" &&
          this.deps.repo.forAutomationRun(run.id)?.id !== run.sessionId)
      )
        continue;
      if (run.sessionId) this.sessionRuns.set(run.sessionId, run.id);
    }
    this.unsubscribe = this.deps.store.subscribe((events) => {
      setImmediate(() => this.onEvents(events));
    });
    this.scheduler.start();
  }

  stop(): void {
    this.unsubscribe?.();
    this.scheduler.stop();
    this.sources.stop();
  }

  // ---------------------------------------------------------------- state

  /** Global switch, project switch, the automation (or its per-project override), fit. */
  isEnabled(automation: Automation, project: Project): boolean {
    if (!this.deps.settings.get().automations.enabled || project.archivedAt) return false;
    if (!this.schedules.projectSettings(project.id).enabled) return false;
    if (automation.action.type === "triage" && project.kind !== "github") return false;
    return this.switchedOn(automation, project);
  }

  /** Enabled in the project, and not paused there. */
  private active(automation: Automation, project: Project): boolean {
    return (
      this.isEnabled(automation, project) && !this.schedules.get(automation.id, project.id)?.paused
    );
  }

  /** The automation's own switch, or its override in this project (automations for all projects). */
  private switchedOn(automation: Automation, project: Project): boolean {
    if (automation.target.type === "project") return automation.enabled;
    const override = this.schedules.get(automation.id, project.id)?.enabledOverride;
    return override ?? automation.enabled;
  }

  /** The permission level of a run's session in this project, capped at the approved one. */
  runAutonomy(automation: Automation, project: Project, byPerson = false) {
    return runAutonomy(automation, {
      fallback: this.defaultAutonomy(project),
      on: this.switchedOn(automation, project),
      byPerson,
    });
  }

  /**
   * Whether scheduled and event automations fire on their own in this project. In Manual
   * mode (§10.1) they don't: only runs someone starts (the user or a PM) happen.
   */
  firesOnItsOwn(project: Project): boolean {
    return project.autonomyMode !== "manual";
  }

  /** Projects an automation applies to. */
  targets(automation: Automation): Project[] {
    if (automation.target.type === "project") {
      const id = automation.target.projectId;
      return this.deps.projects.list().filter((p) => p.id === id);
    }
    return this.deps.projects.list().filter((p) => !p.archivedAt);
  }

  /** Enabled, unpaused cron automations per project. */
  pairs(): SchedulePair[] {
    const out: SchedulePair[] = [];
    for (const automation of this.definitions.all()) {
      const trigger = automation.trigger;
      if (trigger.type !== "cron") continue;
      for (const project of this.targets(automation)) {
        if (!this.active(automation, project) || !this.firesOnItsOwn(project)) continue;
        out.push({
          automation,
          project,
          expression: trigger.expression,
          timezone: effectiveTimezone(project, trigger.timezone),
        });
      }
    }
    return out;
  }

  list(projectId?: string): AutomationListResponse {
    if (projectId) this.deps.projects.get(projectId);
    const automations: AutomationListItem[] = [];
    for (const automation of this.definitions.all()) {
      const projects = this.targets(automation).filter((p) => !projectId || p.id === projectId);
      if (projectId && projects.length === 0) continue;
      automations.push({
        automation,
        states: projects.map((p) => this.state(automation, p)),
        // A project's list shows that project's own newest run, not another project's.
        lastRun: this.runs.latest(automation.id, projectId),
        path: this.sources.pathOf(automation.id),
        readOnly: automation.source !== "database",
        revision: revisionOf(automation),
      });
    }
    return { automations, errors: this.sources.fileErrors() };
  }

  state(automation: Automation, project: Project): AutomationState {
    const row = this.schedules.get(automation.id, project.id);
    const enabled = this.isEnabled(automation, project);
    const live =
      enabled && !row?.paused && automation.trigger.type === "cron" && this.firesOnItsOwn(project);
    return {
      projectId: project.id,
      enabled,
      enabledOverride: row?.enabledOverride ?? null,
      paused: row?.paused ?? false,
      nextRunAt: live ? (row?.nextRunAt ?? null) : null,
      skipNextAt: live ? (row?.skipAt ?? null) : null,
    };
  }

  /** Re-read files and recompute schedules (after definition or project changes). */
  refresh(): void {
    this.scheduler.refresh();
  }

  // ---------------------------------------------------------------- AutomationPort

  listScheduledRuns(projectId: string | null, limit = 10): ScheduledRun[] {
    return this.scheduler.upcoming(projectId, limit);
  }

  async skipNextRun(automationId: string, projectId: string): Promise<ScheduledRun | null> {
    this.inProject(automationId, projectId);
    if (!this.scheduler.skipNext(automationId, projectId)) return null;
    return (
      this.scheduler.upcoming(projectId, 100).find((r) => r.automationId === automationId) ?? null
    );
  }

  /** Undo `skipNextRun`; returns the next run (now not skipped), or null when none was skipped. */
  async unskipNextRun(automationId: string, projectId: string): Promise<ScheduledRun | null> {
    this.inProject(automationId, projectId);
    if (!this.scheduler.unskipNext(automationId, projectId)) return null;
    return (
      this.scheduler.upcoming(projectId, 100).find((r) => r.automationId === automationId) ?? null
    );
  }

  /** Whether it is switched on in that project (its own switch, or the project's override). */
  isOn(automationId: string, projectId: string): boolean {
    const { automation, project } = this.inProject(automationId, projectId);
    return this.switchedOn(automation, project);
  }

  /** Whether the PM set the pause it has now. Not kept over a restart: then the user decides. */
  pausedByPm(automationId: string, projectId: string): boolean {
    return this.pmPauses.has(`${automationId}\n${projectId}`);
  }

  async pause(automationId: string, projectId: string, by: "user" | "pm" = "user"): Promise<void> {
    this.inProject(automationId, projectId);
    const key = `${automationId}\n${projectId}`;
    if (by === "user") this.pmPauses.delete(key);
    else if (!this.schedules.get(automationId, projectId)?.paused) this.pmPauses.add(key);
    this.schedules.upsert(automationId, projectId, { paused: true });
    this.scheduler.refresh();
  }

  async resume(automationId: string, projectId: string, by: "user" | "pm" = "user"): Promise<void> {
    this.inProject(automationId, projectId);
    this.pmPauses.delete(`${automationId}\n${projectId}`);
    this.schedules.upsert(automationId, projectId, {
      paused: false,
      nextRunAt: null,
      // A run the user skipped stays skipped when the PM lifts its own pause.
      ...(by === "user" ? { skipAt: null } : {}),
    });
    this.scheduler.refresh();
  }

  /** Budget, reconnect and queue wakes re-admit pending runs through the current definition. */
  releaseHeld(): Promise<void> {
    return this.waiting.release();
  }

  async cancelQueuedRun(runId: string, projectId: string): Promise<void> {
    await this.waiting.cancel(runId, projectId);
  }

  private defaultAutonomy(project: Project) {
    return project.autonomy ?? this.deps.settings.get().autonomy.default;
  }

  /**
   * Run now (`run_automation`, `POST /api/automations/:id/run`), with the conflict check.
   * `byPerson`: the user started it in Automations, so it runs at the level it asks for; a PM's
   * run gets no more than the level a person approved.
   */
  async run(
    automationId: string,
    req: RunAutomationRequest,
    opts: { byPerson?: boolean } = {},
  ): Promise<RunAutomationResponse> {
    const { automation, project } = this.inProject(automationId, req.projectId);
    assertSeen(automation, req.revision);
    const fire = this.fireRequest(automation, project, "manual", req.context);
    const autonomy = this.runAutonomy(automation, project, opts.byPerson);
    return this.fire({ ...fire, conflict: req.conflict, autonomy });
  }

  /** Dry-run simulation with a sample trigger; zero side effects. */
  testRun(automationId: string, req: AutomationTestRunRequest): AutomationTestRunResponse {
    const { automation, project } = this.inProject(automationId, req.projectId);
    return simulateAutomationRun(
      {
        runs: this.runs,
        repo: this.deps.repo,
        sessions: this.deps.sessions,
        schedules: this.schedules,
        isEnabled: (a, p) => this.isEnabled(a, p),
        runAutonomy: (a, p, byPerson) => this.runAutonomy(a, p, byPerson),
        firesOnItsOwn: (p) => this.firesOnItsOwn(p),
        now: this.now,
      },
      automation,
      project,
      req,
    );
  }

  // ---------------------------------------------------------------- internals

  private inProject(automationId: string, projectId: string) {
    const automation = this.definitions.get(automationId);
    const project = this.targets(automation).find((p) => p.id === projectId);
    if (!project) {
      throw notFound(
        `Automation ${automationId} does not run in that project`,
        "automation_not_found",
      );
    }
    return { automation, project };
  }

  private fireRequest(
    automation: Automation,
    project: Project,
    triggeredBy: FireRequest["triggeredBy"],
    extra: TemplateVars = {},
  ): FireRequest {
    const timezone = automationTimezone(automation, project);
    return {
      automation,
      project,
      triggeredBy,
      timezone,
      vars: { ...baseVars(project, this.now(), timezone), ...extra },
      autonomy: this.runAutonomy(automation, project),
    };
  }

  /** Run, and track the session of a session run until it finishes. */
  private async fire(req: FireRequest): Promise<RunAutomationResponse> {
    const res = await this.executor.fire(await withHygieneReport(req, this.now()));
    this.track(res, req.automation);
    return res;
  }

  private track(res: RunAutomationResponse, automation: Automation): void {
    if (
      (res.status === "started" || res.status === "queued") &&
      res.sessionId &&
      !res.run.intent &&
      automation.action.type === "start_session" &&
      (res.run.status === "queued" || res.run.status === "running")
    ) {
      this.sessionRuns.set(res.sessionId, res.run.id);
    }
  }

  /** The occurrence a PM skipped becomes a skipped run (it also notifies the PM). */
  private recordPmSkip(pair: SchedulePair): void {
    const req = this.fireRequest(pair.automation, pair.project, "cron");
    this.executor.recordSkipped(this.executor.newRun(req), "skipped_by_pm");
  }

  /** The project's triage automation that is on; also a paused one only when asked for. */
  private triageAutomation(
    projectId: string,
    opts: { evenPaused?: boolean } = {},
  ): Automation | undefined {
    const project = this.deps.projects.list().find((p) => p.id === projectId);
    if (!project) return undefined;
    return this.definitions
      .all()
      .find(
        (a) =>
          a.action.type === "triage" &&
          this.targets(a).some((p) => p.id === projectId) &&
          (opts.evenPaused ? this.isEnabled(a, project) : this.active(a, project)),
      );
  }

  private onEvents(events: RawEventEnvelope[]): void {
    try {
      if (events.some((e) => DEFINITION_EVENTS.has(e.type))) {
        // A new project gets the starter set, disabled (§10).
        for (const e of events) {
          if (e.type !== "project.created") continue;
          this.definitions.starterSet((e.payload as { project: Project }).project.id, false);
        }
        if (events.some((e) => e.type.startsWith("project."))) this.sources.reload();
        this.scheduler.refresh();
      }
      this.syncSessions(events);
      this.events.dispatch(events);
    } catch (error) {
      this.deps.log?.(`automations: ${errorMessage(error)}`);
    }
  }

  private syncSessions(events: RawEventEnvelope[]): void {
    const touched = new Set<string>();
    for (const e of events)
      if (e.sessionId && this.sessionRuns.has(e.sessionId)) touched.add(e.sessionId);
    for (const sessionId of touched) {
      const runId = this.sessionRuns.get(sessionId);
      const run = runId ? this.runs.find(runId) : undefined;
      const session = this.deps.repo.find(sessionId)?.session;
      if (!run || !session) {
        this.sessionRuns.delete(sessionId);
        continue;
      }
      const next = this.executor.syncFromSession(run, session) ?? run;
      if (next.status !== "queued" && next.status !== "running") this.sessionRuns.delete(sessionId);
    }
  }
}
