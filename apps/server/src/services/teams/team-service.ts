import { randomUUID } from "node:crypto";
import type {
  BudgetHold,
  Session,
  TeamBudgetRaise,
  TeamGateDecision,
  TeamRun,
  TeamSession,
} from "@agent-rishi/contracts";
import { teamRoleLimit } from "@agent-rishi/contracts";
import { desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/client";
import { teamRuns } from "../../db/schema";
import type { EventStore } from "../../events/store";
import { conflict, errorMessage, notFound, safely } from "../errors";
import type { InboxService } from "../inbox-service";
import type { ProjectService } from "../projects/project-service";
import { driveParallelValidation, type OfferedModels } from "./parallel-validate";
import type { SessionPlanningModels } from "./planning-models";
import { NO_REPORT } from "./step-failures";
import type { TeamCatalog } from "./team-catalog";
import { syncTeamModelNotices, teamGateEvents } from "./team-notices";
import { needsTeamPermissions, permissionGate, roleSession } from "./team-permissions";
import {
  acceptTeamReport,
  advanceTeamStep,
  askAgain,
  excludedProviders,
  reportInputs,
  teamPrompt,
  teamRole,
  withoutFailures,
} from "./team-state";

interface Dependencies {
  db: Db;
  store: EventStore;
  projects: ProjectService;
  catalog: TeamCatalog;
  inbox: InboxService;
  models: Pick<SessionPlanningModels, "chooseRole" | "startRole" | "retire" | "observe">;
  availableModels?: OfferedModels;
  release: () => void;
  limits: (team: TeamSession) => BudgetHold[];
  log?: (line: string) => void;
}

const TICK_MS = 4_000;
const ACTIVE: TeamRun["status"][] = [
  "ready",
  "running",
  "waiting_model",
  "waiting_budget",
  "waiting_permission",
];

export class TeamService {
  private running = new Map<string, Promise<void>>();
  private modelReady = new Map<string, { target: string; at: number }>();
  private interval?: NodeJS.Timeout;
  private soon?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private readonly look = () => safely("team runs", this.deps.log, () => this.tick());

  constructor(private readonly deps: Dependencies) {}

  start(): void {
    if (this.interval) return;
    this.interval = setInterval(this.look, TICK_MS).unref();
    this.unsubscribe = this.deps.store.subscribe((events) => {
      if (events.some(({ type }) => type === "session.updated" || type === "team_run.updated"))
        this.wake();
    });
    this.wake();
  }

  async stop(): Promise<void> {
    clearInterval(this.interval);
    clearTimeout(this.soon);
    this.interval = this.soon = undefined;
    this.unsubscribe?.();
    await Promise.allSettled(this.running.values());
  }

  catalog(projectId: string) {
    return this.deps.catalog.list(projectId);
  }

  list(projectId: string): TeamRun[] {
    this.deps.projects.get(projectId);
    return this.deps.db
      .select()
      .from(teamRuns)
      .where(eq(teamRuns.projectId, projectId))
      .orderBy(desc(teamRuns.updatedAt))
      .all()
      .map(({ run }) => run);
  }

  summary(projectId: string) {
    return this.deps.db
      .select({ run: teamRuns.run })
      .from(teamRuns)
      .where(eq(teamRuns.projectId, projectId))
      .orderBy(desc(teamRuns.updatedAt))
      .limit(5)
      .all()
      .map(({ run }) => ({
        id: run.id,
        goal: run.goal,
        team: run.definition.name,
        step: run.definition.steps[run.step]?.id ?? null,
        status: run.status,
        reason: run.reason,
      }));
  }

  get(id: string): TeamRun {
    const row = this.deps.db.select().from(teamRuns).where(eq(teamRuns.id, id)).get();
    if (!row) throw notFound("Team run not found", "team_run_not_found");
    return row.run;
  }

  permitsSession(session: Session): boolean {
    if (
      !session.team?.permissions ||
      !session.projectId ||
      this.deps.projects.get(session.projectId).archivedAt ||
      session.archivedAt ||
      ["failed", "stopped", "completed", "interrupted"].includes(session.status)
    )
      return false;
    const row = this.deps.db
      .select({ run: teamRuns.run })
      .from(teamRuns)
      .where(eq(teamRuns.id, session.team.runId))
      .get();
    const run = row?.run;
    const step = run?.definition.steps[run.step];
    const working =
      run?.active?.sessionId === session.id ||
      run?.parallel?.some((s) => s.status === "running" && s.sessionId === session.id);
    if (
      !run?.permissionApproval ||
      !step ||
      !working ||
      run.projectId !== session.projectId ||
      run.definition.id !== session.team.teamId
    )
      return false;
    const role = teamRole(run, step);
    return Boolean(
      role &&
        role.id === session.team.roleId &&
        role.rights.join(",") === session.team.permissions.rights.join(",") &&
        role.vaultGrants.join(",") === session.team.permissions.vaultItemIds.join(","),
    );
  }

  create(projectId: string, teamId: string, goal: string): TeamRun {
    if (this.deps.projects.get(projectId).archivedAt)
      throw conflict("The project is archived", "project_archived");
    const { definition, roles } = this.deps.catalog.get(projectId, teamId);
    const gate = needsTeamPermissions(roles) ? randomUUID() : null;
    const now = new Date().toISOString();
    return this.save({
      id: randomUUID(),
      projectId,
      definition,
      roles,
      goal,
      context: [],
      status: gate ? "awaiting_approval" : "ready",
      reason: null,
      step: 0,
      reports: [],
      approvals: [],
      loop: { phase: "plan", reviews: 0 },
      active: null,
      gateId: gate,
      createdAt: now,
      updatedAt: now,
    });
  }

  decide(id: string, decision: TeamGateDecision): TeamRun {
    const run = this.get(id);
    const step = run.definition.steps[run.step];
    if (
      run.status === "awaiting_approval" &&
      run.gateId === decision.gateId &&
      permissionGate(run)
    ) {
      return this.save(
        decision.action === "approve"
          ? {
              ...run,
              status: "ready",
              gateId: null,
              permissionApproval: { gateId: decision.gateId, approvedAt: new Date().toISOString() },
            }
          : { ...run, status: "cancelled", gateId: null },
      );
    }
    if (
      run.status !== "awaiting_approval" ||
      run.gateId !== decision.gateId ||
      step?.kind !== "owner_approval"
    ) {
      throw conflict("This team approval has been superseded", "stale_team_approval");
    }
    const next = {
      ...run,
      approvals: [
        ...run.approvals,
        { ...decision, stepId: step.id, decidedAt: new Date().toISOString() },
      ],
    };
    return this.save(
      decision.action === "approve"
        ? advanceTeamStep(next)
        : { ...next, status: "cancelled", gateId: null, reason: null },
    );
  }

  resume(id: string, context?: string): TeamRun {
    const run = this.get(id);
    if (run.status !== "queued" || run.active || this.running.has(id)) {
      throw conflict("This team run is not queued for manual resume", "team_run_not_queued");
    }
    return this.save({
      ...withoutFailures(run),
      status: "ready",
      reason: null,
      context: context ? [...run.context, context] : run.context,
      loop: run.reason === "review_limit" ? { phase: "plan", reviews: 0 } : run.loop,
    });
  }

  raiseBudget(id: string, change: TeamBudgetRaise): TeamRun {
    const run = this.get(id);
    if (run.status !== "waiting_budget") throw conflict("This team run is not held by a budget");
    const current = change.roleId
      ? teamRoleLimit(run, change.roleId)
      : (run.runLimitUsd ?? run.definition.budget?.limitUsd);
    const holds = this.deps.limits({
      teamId: run.definition.id,
      runId: run.id,
      roleId: change.roleId ?? "",
    });
    const scope = change.roleId ? `role:${change.roleId}` : "run";
    const spent =
      holds.find(({ budgetId }) => budgetId === `team-limit:${run.id}:${scope}`)?.spentUsd ?? 0;
    if (current === undefined || change.limitUsd <= Math.max(current, spent)) {
      throw conflict("Raise the existing limit above accounted spend", "team_budget_limit");
    }
    const next = this.save(
      change.roleId
        ? { ...run, roleLimitsUsd: { ...run.roleLimitsUsd, [change.roleId]: change.limitUsd } }
        : { ...run, runLimitUsd: change.limitUsd },
    );
    this.deps.release();
    return next;
  }

  private save(run: TeamRun): TeamRun {
    const next = { ...run, updatedAt: new Date().toISOString() };
    this.deps.store.append([
      { type: "team_run.updated", sessionId: null, payload: { run: next } },
      ...teamGateEvents(this.deps.inbox, next),
    ]);
    return this.get(next.id);
  }

  private wake(): void {
    if (this.soon || !this.interval) return;
    this.soon = setTimeout(() => {
      this.soon = undefined;
      this.look();
    }, 25).unref();
  }

  private tick(): void {
    if (!this.interval) return;
    const { db, inbox, projects } = this.deps;
    const rows = db.select().from(teamRuns).where(inArray(teamRuns.status, ACTIVE)).all();
    const runs = rows.map((row) => row.run).filter((r) => !projects.get(r.projectId).archivedAt);
    syncTeamModelNotices(inbox, runs);
    for (const { id } of runs) {
      if (this.running.has(id)) continue;
      const work = Promise.resolve()
        .then(() => this.advance(id))
        .catch((error) => this.deps.log?.(`team run ${id}: ${errorMessage(error)}`))
        .finally(() => this.running.delete(id));
      this.running.set(id, work);
    }
  }

  private async advance(id: string): Promise<void> {
    if (!this.interval) return;
    const run = this.get(id);
    const project = this.deps.projects.get(run.projectId);
    if (project.archivedAt || !ACTIVE.includes(run.status)) return;
    if (!run.active && permissionGate(run)) {
      this.save({ ...run, status: "awaiting_approval", gateId: randomUUID(), reason: null });
      return;
    }
    const step = run.definition.steps[run.step];
    if (!step) return;
    if (step.kind === "owner_approval") {
      this.save({ ...run, status: "awaiting_approval", gateId: randomUUID(), reason: null });
      return;
    }
    const role = teamRole(run, step);
    if (!role) throw new Error("Missing snapshotted team role");
    if (step.kind === "parallel_validate") {
      await driveParallelValidation(
        {
          models: this.deps.models,
          availableModels: this.deps.availableModels,
          limits: this.deps.limits,
          save: (nextRun) => this.save(nextRun),
          get: (runId) => this.get(runId),
          log: this.deps.log,
        },
        run,
        step,
        role,
        project,
      );
      return;
    }
    if (run.active) {
      await this.observe(run, step, role);
      return;
    }
    const team = roleSession(run, role);
    const limit = this.deps.limits(team)[0];
    if (limit) {
      if (run.status !== "waiting_budget" || run.reason !== limit.reason) {
        this.save({ ...run, status: "waiting_budget", reason: limit.reason });
      }
      return;
    }
    const selection = this.deps.models.chooseRole(project, {
      team,
      excluded: excludedProviders(run, step, role),
      model: role.model,
    });
    if (!("target" in selection)) {
      this.modelReady.delete(id);
      if (run.status !== selection.status || run.reason !== selection.reason)
        this.save({ ...run, ...selection });
      return;
    }
    if (run.status === "waiting_model") {
      const target = JSON.stringify(selection.target);
      const previous = this.modelReady.get(id);
      if (previous?.target !== target) this.modelReady.set(id, { target, at: Date.now() });
      if (previous?.target !== target || Date.now() - previous.at < 2_000) return;
    }
    this.modelReady.delete(id);
    const sessionId = randomUUID();
    const inputs = reportInputs(run, step);
    const bound = this.save({
      ...run,
      status: "running",
      reason: null,
      active: { sessionId, counted: false, inputReportIds: inputs.map(({ id }) => id) },
    });
    try {
      const title = `${run.definition.name} · ${role.name}`.slice(0, 200);
      await this.deps.models.startRole(
        {
          sessionId,
          projectId: run.projectId,
          title,
          team,
          prompt: teamPrompt(run, step, role, inputs),
        },
        selection.target,
      );
      if (this.interval) await this.observe(this.get(id), step, role);
    } catch (error) {
      if (!this.interval) return;
      this.deps.log?.(`team dispatch ${run.id}: ${errorMessage(error)}`);
      const current = this.get(id);
      if (current.active?.sessionId !== sessionId) return;
      if (this.deps.models.observe(sessionId).state !== "missing")
        await this.observe(current, step, role);
      else this.save({ ...bound, status: "queued", reason: "start_refused", active: null });
    }
  }

  private async observe(
    run: TeamRun,
    step: TeamRun["definition"]["steps"][number],
    role: TeamRun["roles"][number],
  ) {
    const active = run.active;
    if (!active) return;
    const observed = this.deps.models.observe(active.sessionId);
    if (observed.state === "missing") {
      this.save({ ...run, active: null, status: "ready", reason: null });
      return;
    }
    if (observed.state === "held" || observed.state === "pending") {
      if (observed.state === "held") {
        const hold = this.deps.limits({
          teamId: run.definition.id,
          runId: run.id,
          roleId: role.id,
        })[0];
        const reason = hold?.reason ?? "usage_budget";
        if (run.status !== "waiting_budget" || run.reason !== reason)
          this.save({ ...run, status: "waiting_budget", reason });
      }
      return;
    }
    const counted = observed.state !== "failed" || observed.counted;
    const next: TeamRun =
      active.counted || !counted
        ? run
        : {
            ...run,
            active: { ...active, counted: true },
            status: "running",
            reason: null,
            loop: {
              ...run.loop,
              reviews:
                run.loop.reviews +
                (step.kind === "review_loop" && run.loop.phase === "review" ? 1 : 0),
            },
          };
    if (observed.state === "started") {
      if (next !== run) this.save(next);
      return;
    }
    let result: TeamRun = {
      ...withoutFailures(next),
      status: "queued",
      reason: "invalid_report",
      active: null,
    };
    if (observed.state === "finished") {
      try {
        result = acceptTeamReport(next, step, role, observed.provider, observed.report);
      } catch (error) {
        this.deps.log?.(`team report ${run.id}: ${errorMessage(error)}`);
        if (error instanceof z.ZodError)
          result = askAgain(next, step, role, z.prettifyError(error));
      }
    } else if (observed.state === "failed") {
      if (observed.reason === "invalid_planning_report")
        result = askAgain(next, step, role, NO_REPORT);
      else if (observed.tryOtherModel)
        result = { ...next, active: null, status: "ready", reason: observed.reason };
      else result = { ...result, reason: observed.reason };
    }
    if (
      result.step === run.step &&
      step.kind === "review_loop" &&
      result.loop.reviews >= step.maxRounds
    ) {
      result = {
        ...result,
        status: "queued",
        reason: "review_limit",
        loop: { ...result.loop, phase: "plan" },
      };
    }
    this.save(result);
    await this.deps.models.retire(active.sessionId);
  }
}
