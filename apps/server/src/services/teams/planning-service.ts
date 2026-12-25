import { randomUUID } from "node:crypto";
import {
  CreateGithubIssueRequest,
  type PlanningApprovalDecision,
  type PlanningRun,
  type ResumePlanningRun,
  type StartPlanningRun,
} from "@agent-rishi/contracts";
import { asc, desc, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import type { Db } from "../../db/client";
import { planningRuns } from "../../db/schema";
import type { EventStore } from "../../events/store";
import { conflict, errorMessage, notFound, safely } from "../errors";
import { GithubNotConnectedError } from "../github/client";
import type { InboxService } from "../inbox-service";
import type { ProjectService } from "../projects/project-service";
import { savePlanningDocument } from "./planning-document";
import { planningApprovalNotice, syncPlanningWaitNotices } from "./planning-inbox";
import {
  currentApproval,
  issueBody,
  nextTask,
  type PlanningGithub,
  recordIssue,
  taskMarker,
} from "./planning-issues";
import type { PlanningModels } from "./planning-models";
import { acceptReport, decideApproval, modelStage, nextAutomaticCycle } from "./planning-state";
import { failedStep } from "./planning-step";

interface Dependencies {
  home: string;
  db: Db;
  store: EventStore;
  projects: ProjectService;
  inbox: InboxService;
  models: PlanningModels;
  github: PlanningGithub;
  log?: (message: string) => void;
}

const CHECK_MS = 5_000;
const MODEL_STABLE_MS = 2_000;
const RECONCILE_MS = 60_000;
const LIVE = ["ready", "running", "waiting_model", "waiting_budget", "queued"] as const;

export class PlanningService {
  private readonly active = new Map<string, Promise<void>>();
  private readonly modelReadyAt = new Map<string, number>();
  private readonly reconcileAt = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe: (() => void) | undefined;
  private stopped = true;
  private wakeQueued = false;

  constructor(private readonly deps: Dependencies) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.unsubscribe = this.deps.store.subscribe((events) => {
      if (events.some(({ type }) => type === "session.updated" || type === "planning_run.updated"))
        this.wake();
    });
    this.wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.wakeQueued = false;
    await Promise.allSettled(this.active.values());
  }

  list(projectId: string): PlanningRun[] {
    this.deps.projects.get(projectId);
    return this.deps.db
      .select()
      .from(planningRuns)
      .where(eq(planningRuns.projectId, projectId))
      .orderBy(desc(planningRuns.updatedAt))
      .all()
      .map(({ run }) => run);
  }

  summary(projectId: string) {
    return this.deps.db
      .select()
      .from(planningRuns)
      .where(eq(planningRuns.projectId, projectId))
      .orderBy(desc(planningRuns.updatedAt))
      .limit(5)
      .all()
      .map(({ run: { id, goal, stage, status, reason, updatedAt, workspaceOutput } }) => ({
        id,
        goal,
        stage,
        status,
        reason,
        updatedAt,
        ...(workspaceOutput ? { workspaceOutput } : {}),
      }));
  }

  get(id: string): PlanningRun {
    const row = this.deps.db.select().from(planningRuns).where(eq(planningRuns.id, id)).get();
    if (!row) throw notFound("Planning run not found", "planning_run_not_found");
    return row.run;
  }

  create(projectId: string, input: z.infer<typeof StartPlanningRun>): PlanningRun {
    const project = this.deps.projects.get(projectId);
    if (project.archivedAt) throw conflict("The project is archived", "project_archived");
    const now = new Date().toISOString();
    return this.save({
      id: randomUUID(),
      projectId,
      goal: input.goal,
      targetBudgetUsd: input.targetBudgetUsd ?? null,
      stage: "research",
      status: "ready",
      reason: null,
      context: [],
      reports: [],
      planProvider: null,
      reviewsDispatched: 0,
      ...(input.maxReviewCycles !== undefined ? { maxReviewCycles: input.maxReviewCycles } : {}),
      automaticCycles: 0,
      active: null,
      approval: null,
      approvedRepository: null,
      workspaceOutput: project.kind === "local" && !project.isGitRepo ? { path: null } : null,
      claimedTask: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  approve(id: string, decision: PlanningApprovalDecision): PlanningRun {
    const run = this.get(id);
    const project = this.deps.projects.get(run.projectId);
    if (decision.action === "approve" && project.archivedAt)
      throw conflict("The project is archived", "project_archived");
    // Old pending runs did not record an output destination.
    const pending =
      run.workspaceOutput === undefined && project.kind === "local" && !project.isGitRepo
        ? { ...run, workspaceOutput: { path: null } }
        : run;
    const repository = this.repository(run.projectId);
    // The project moved since the card was shown: it asks again, naming the repository it is now.
    if (
      decision.action === "approve" &&
      !pending.workspaceOutput &&
      run.askedRepository !== undefined
    ) {
      if (repository !== run.askedRepository) {
        this.save({ ...run, askedRepository: undefined });
        throw conflict(
          `This project now uses ${repository ?? "no GitHub repository"}. The approval card names it: read it, then decide again.`,
          "stale_planning_approval",
        );
      }
    }
    return this.save(decideApproval(pending, decision, repository));
  }

  resume(id: string, { evidence }: z.infer<typeof ResumePlanningRun>): PlanningRun {
    const run = this.get(id);
    if (run.status !== "queued" || run.active || this.active.has(run.id)) {
      throw conflict("This run is not queued for manual resume.", "planning_run_not_queued");
    }
    if (run.stage === "document") return this.save({ ...run, status: "ready", reason: null });
    if (run.stage === "issues") {
      this.reconcileAt.delete(id);
      if (run.claimedTask) {
        this.wake();
        return run;
      }
      return this.save({ ...run, status: "ready", reason: null });
    }
    const cycleEnded = run.reason === "review_cycle_complete";
    return this.save({
      ...run,
      stage: evidence || cycleEnded ? "research" : run.stage,
      status: "ready",
      reason: null,
      context: evidence ? [...run.context, evidence] : run.context,
      reviewsDispatched: cycleEnded ? 0 : run.reviewsDispatched,
    });
  }

  private wake(): void {
    if (this.stopped || this.wakeQueued) return;
    this.wakeQueued = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.wakeQueued = false;
      this.look();
    }, 25).unref();
  }

  private save(run: PlanningRun): PlanningRun {
    const next = { ...run, updatedAt: new Date().toISOString() };
    if (next.status !== "awaiting_approval") delete next.askedRepository;
    else next.askedRepository ??= this.repository(run.projectId);
    this.deps.store.append([
      { type: "planning_run.updated", sessionId: null, payload: { run: next } },
      ...planningApprovalNotice(this.deps.inbox, next),
    ]);
    return this.get(next.id);
  }

  private look(): void {
    this.timer = undefined;
    if (this.stopped) return;
    safely("planning runs", this.deps.log, () => this.tick());
    this.timer ??= setTimeout(() => this.look(), CHECK_MS).unref();
  }

  private tick(): void {
    const runs = this.deps.db
      .select()
      .from(planningRuns)
      .where(inArray(planningRuns.status, LIVE))
      .orderBy(asc(planningRuns.updatedAt))
      .all()
      .map(({ run }) => run);
    syncPlanningWaitNotices(this.deps.inbox, runs);
    for (const run of runs) {
      if (this.active.has(run.id)) continue;
      const eligible =
        run.status !== "queued" ||
        nextAutomaticCycle(run) ||
        (run.stage === "issues" &&
          run.claimedTask &&
          Date.now() >= (this.reconcileAt.get(run.id) ?? 0));
      if (!eligible) continue;
      const work = Promise.resolve()
        .then(() => this.advance(run.id))
        .catch((error: unknown) => {
          this.deps.log?.(`planning run ${run.id}: ${errorMessage(error)}`);
        })
        .finally(() => this.active.delete(run.id));
      this.active.set(run.id, work);
    }
  }

  private async advance(id: string): Promise<void> {
    if (this.stopped) return;
    const run = this.get(id);
    const project = this.deps.projects.get(run.projectId);
    if (project.archivedAt) return;
    if (run.stage === "issues") return this.issue(run);
    if (run.stage === "document") {
      this.document(run, project.path);
      return;
    }
    const stage = modelStage(run);
    if (!stage) return;
    if (run.active) return this.observe(run);
    if (run.status === "queued") {
      const next = nextAutomaticCycle(run);
      if (next) this.save(next);
      return;
    }
    const selection = this.deps.models.choose(run, project);
    if (!("target" in selection)) {
      this.modelReadyAt.delete(run.id);
      if (run.status !== selection.status || run.reason !== selection.reason)
        this.save({ ...run, ...selection });
      return;
    }
    if (run.status === "waiting_model") {
      const now = Date.now();
      const stableAt = this.modelReadyAt.get(run.id) ?? now + MODEL_STABLE_MS;
      this.modelReadyAt.set(run.id, stableAt);
      if (now < stableAt) return;
    }
    this.modelReadyAt.delete(run.id);
    const sessionId = randomUUID();
    const bound = this.save({
      ...run,
      status: "running",
      reason: null,
      active: { sessionId, counted: false },
    });
    try {
      await this.deps.models.start(bound, stage, selection.target);
      if (!this.stopped) await this.observe(bound);
    } catch (error) {
      if (this.stopped) return;
      this.deps.log?.(`planning dispatch ${bound.id}: ${errorMessage(error)}`);
      if (this.deps.models.observe(sessionId).state !== "missing") return this.observe(bound);
      this.save({ ...bound, active: null, status: "queued", reason: "planning_start_refused" });
    }
  }

  private async observe(run: PlanningRun): Promise<void> {
    if (!run.active) return;
    const { sessionId } = run.active;
    const observed = this.deps.models.observe(sessionId);
    if (observed.state === "missing") {
      this.save({ ...run, active: null, status: "ready", reason: null });
      return;
    }
    if (observed.state === "held") {
      if (run.status !== "waiting_budget")
        this.save({ ...run, status: "waiting_budget", reason: "usage_budget" });
      return;
    }
    if (observed.state === "pending") return;
    const counted = observed.state !== "failed" || observed.counted;
    const next =
      !run.active.counted && counted
        ? {
            ...run,
            status: "running" as const,
            reason: null,
            active: { sessionId, counted: true },
            reviewsDispatched: run.reviewsDispatched + (run.stage === "review" ? 1 : 0),
          }
        : run;
    if (observed.state === "started") {
      if (next !== run) this.save(next);
      return;
    }
    let updated: PlanningRun;
    if (observed.state === "finished") {
      try {
        updated = acceptReport(next, observed.report, observed.provider);
      } catch (error) {
        this.deps.log?.(`planning report ${run.id}: ${errorMessage(error)}`);
        updated = failedStep(next, "invalid_planning_report");
      }
    } else if (observed.state === "failed") {
      updated = failedStep(next, observed.reason);
      if (observed.tryOtherModel && updated.reason !== "review_cycle_complete") {
        updated = { ...updated, status: "ready", reason: null };
      }
    } else {
      return;
    }
    this.save(updated);
    await this.deps.models.retire(sessionId);
  }

  private document(run: PlanningRun, root: string): void {
    let path: string;
    try {
      path = savePlanningDocument(run, root, this.deps.home);
    } catch (error) {
      this.deps.log?.(`planning document ${run.id}: ${errorMessage(error)}`);
      this.save({ ...run, status: "queued", reason: "planning_document_failed" });
      return;
    }
    this.save({ ...run, status: "completed", reason: null, workspaceOutput: { path } });
  }

  private repository(projectId: string): string | null {
    const project = this.deps.projects.get(projectId);
    return project.kind === "github" &&
      project.isGitRepo &&
      !project.archivedAt &&
      !project.remoteWarning
      ? `${project.github.owner.toLowerCase()}/${project.github.repo.toLowerCase()}`
      : null;
  }

  private async issue(run: PlanningRun): Promise<void> {
    if (!currentApproval(run) || run.approvedRepository !== this.repository(run.projectId)) {
      if (run.reason !== "planning_repository_changed")
        this.save({ ...run, status: "queued", reason: "planning_repository_changed" });
      if (run.claimedTask) this.reconcileAt.set(run.id, Date.now() + RECONCILE_MS);
      return;
    }
    const task = nextTask(run);
    if (!task) {
      this.save(recordIssue({ ...run, reason: null }));
      return;
    }
    if (run.claimedTask) {
      const now = Date.now();
      if (now < (this.reconcileAt.get(run.id) ?? 0)) return;
      this.reconcileAt.set(run.id, now + RECONCILE_MS);
      const found = await this.deps.github.findIssueByMarker(
        run.projectId,
        taskMarker(run.id, task.taskKey),
      );
      if (this.stopped || run.approvedRepository !== this.repository(run.projectId)) return;
      if (found) {
        this.reconcileAt.delete(run.id);
        this.save(
          recordIssue(
            { ...run, status: "ready", reason: null },
            { issueNumber: found.number, url: found.url },
          ),
        );
      } else if (run.reason !== "awaiting_issue_reconciliation") {
        this.save(
          recordIssue({ ...run, status: "queued", reason: "awaiting_issue_reconciliation" }),
        );
      }
      return;
    }
    const request = CreateGithubIssueRequest.safeParse({
      title: task.title,
      body: issueBody(run, task),
      labels: [],
    });
    if (!request.success) {
      this.save({ ...run, status: "queued", reason: "invalid_planning_issue" });
      return;
    }
    const claimer = this.save({
      ...run,
      claimedTask: task.taskKey,
      status: "running",
      reason: null,
    });
    try {
      const issue = await this.deps.github.createIssue(run.projectId, request.data);
      if (!this.stopped)
        this.save(
          recordIssue(
            { ...claimer, status: "ready" },
            { issueNumber: issue.number, url: issue.url },
          ),
        );
    } catch (error) {
      this.deps.log?.(`planning issue ${run.id}/${task.taskKey}: ${errorMessage(error)}`);
      if (this.stopped) return;
      this.save(
        recordIssue(
          error instanceof GithubNotConnectedError
            ? { ...claimer, claimedTask: null, status: "queued", reason: "github_not_connected" }
            : { ...claimer, status: "queued", reason: "awaiting_issue_reconciliation" },
        ),
      );
    }
  }
}
