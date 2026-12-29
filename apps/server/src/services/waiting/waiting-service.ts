import {
  AutomationRun,
  type InboxItem,
  type PlanningRun,
  planningApprovalInboxId,
  type TeamRun,
  teamApprovalInboxId,
  type WaitingBlockerKind,
  type WaitingOutageGroup,
  type WaitingRunEntry,
  type WaitingViewResponse,
} from "@agent-rishi/contracts";
import { desc, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client";
import { automationRuns, planningRuns, teamRuns, turns } from "../../db/schema";
import type { ConnectionService } from "../connections/connection-service";
import type { InboxService } from "../inbox-service";
import type { ProjectService } from "../projects/project-service";
import { UNCERTAIN_START } from "../sessions/reconcile";
import type { SessionRepo } from "../sessions/repo";
import { planningWaitId } from "../teams/planning-inbox";
import { budgetCardId, runBudgetCardId } from "./budget-card";

export interface WaitingServiceDeps {
  db: Db;
  repo: SessionRepo;
  projects: ProjectService;
  inbox: InboxService;
  connections: Pick<ConnectionService, "list">;
}

const OUTAGE_NOTICE_PREFIX = "waiting-outage:";
const OUTAGE_KINDS = new Set<WaitingBlockerKind>([
  "connection_outage",
  "model_unavailable",
  "runner_disconnected",
]);

/**
 * Unified "Why is this waiting?" view across queued sessions, planning runs, team runs, and
 * held automation runs, plus single-notice grouping per outage.
 */
export class WaitingService {
  constructor(private readonly deps: WaitingServiceDeps) {}

  snapshot(projectId?: string): WaitingViewResponse {
    const projectNames = new Map(this.deps.projects.list().map((p) => [p.id, p.name]));
    const connectionsById = new Map(this.deps.connections.list().map((c) => [c.id, c]));
    const openInbox = this.deps.inbox.list();
    const items: WaitingRunEntry[] = [];
    const trackedSessions = new Set<string>();

    // 1. Queued sessions
    for (const { session, meta } of this.deps.repo.queuedWithMeta()) {
      if (projectId && session.projectId !== projectId) continue;
      if (session.status !== "queued") continue;
      trackedSessions.add(session.id);

      const lastTurn = this.deps.db
        .select()
        .from(turns)
        .where(eq(turns.sessionId, session.id))
        .orderBy(desc(turns.startedAt))
        .limit(1)
        .get();
      const lastCompletedStep = lastTurn ? `Turn (${lastTurn.status})` : "Brief prepared & queued";

      const pending = meta?.pending;
      const waitingModel = pending?.waitingModel;
      const hold = pending?.heldBy?.[0];
      const conflictIds = meta?.queuedBehind ?? [];
      let blockerKind: WaitingBlockerKind = "other";
      let blockerKey = `session:${session.id}`;
      let blocker = "Waiting in queue";
      let clearedBy = "Scheduler release";
      let autoResumes = true;
      let actionRequired = false;
      let inboxItemId: string | null = null;

      if (pending?.uncertain)
        ({ blocker, clearedBy, autoResumes, actionRequired } = UNCERTAIN_START);
      else if (hold) {
        blockerKind = "budget";
        blockerKey = `budget:${hold.budgetId}`;
        blocker = hold.reason;
        clearedBy = "Owner approves budget or period resets";
        autoResumes = false;
        actionRequired = true;
        inboxItemId = budgetCardId(openInbox, [hold]);
      } else if (waitingModel) {
        const connId = waitingModel.requestedConnectionId ?? null;
        const conn = connId ? connectionsById.get(connId) : undefined;
        if (waitingModel.blockerKey.includes("runner_disconnected")) {
          blockerKind = "runner_disconnected";
          blockerKey = "runner:disconnected";
          blocker = waitingModel.reason;
          clearedBy = "Runner reconnects";
        } else if (connId) {
          blockerKind = "connection_outage";
          blockerKey = `connection:${connId}`;
          blocker = waitingModel.reason;
          clearedBy = conn
            ? `Connection "${conn.name}" becomes verified and available`
            : `Connection ${connId} becomes available`;
        } else {
          blockerKind = "model_unavailable";
          blockerKey = waitingModel.blockerKey;
          blocker = waitingModel.reason;
          clearedBy = "An eligible model permitted by project policy becomes ready";
        }
        inboxItemId = this.deps.inbox.find(`${OUTAGE_NOTICE_PREFIX}${blockerKey}`)?.id ?? null;
      } else if (conflictIds.length > 0 || pending?.conflictWait) {
        blockerKind = "conflict_queue";
        blockerKey = `conflict:${conflictIds[0] ?? session.workKey}`;
        blocker =
          conflictIds.length > 0
            ? `Queued behind ${conflictIds.length} active work item(s)`
            : "Queued behind active work";
        clearedBy = "Active conflicting session completes";
      }

      items.push({
        id: `session:${session.id}`,
        kind: "session",
        entityId: session.id,
        projectId: session.projectId,
        projectName: session.projectId ? (projectNames.get(session.projectId) ?? null) : null,
        title: session.title ?? session.purpose,
        workKey: session.workKey,
        lastCompletedStep,
        blockerKind,
        blockerKey,
        blocker,
        clearedBy,
        autoResumes,
        actionRequired,
        inboxItemId,
        since: session.updatedAt,
      });
    }

    // 2. Waiting Planning Runs
    const pRows = this.deps.db
      .select()
      .from(planningRuns)
      .where(
        inArray(planningRuns.status, [
          "waiting_model",
          "waiting_budget",
          "awaiting_approval",
          "queued",
        ]),
      )
      .all();
    for (const { run } of pRows) {
      if (projectId && run.projectId !== projectId) continue;
      items.push(this.fromPlanningRun(run, projectNames, openInbox));
    }

    // 3. Waiting Team Runs
    const tRows = this.deps.db
      .select()
      .from(teamRuns)
      .where(
        inArray(teamRuns.status, [
          "waiting_model",
          "waiting_budget",
          "waiting_permission",
          "awaiting_approval",
          "queued",
        ]),
      )
      .all();
    for (const { run } of tRows) {
      if (projectId && run.projectId !== projectId) continue;
      items.push(this.fromTeamRun(run, projectNames, openInbox));
    }

    // 4. Held/queued automation runs not already represented by a queued session
    const aRows = this.deps.db
      .select()
      .from(automationRuns)
      .where(inArray(automationRuns.status, ["held", "queued"]))
      .all();
    for (const row of aRows) {
      const run = AutomationRun.parse(row);
      if (projectId && run.projectId !== projectId) continue;
      if (run.sessionId && trackedSessions.has(run.sessionId)) continue;
      const isHeld = run.status === "held";
      items.push({
        id: `automation:${run.id}`,
        kind: "automation",
        entityId: run.id,
        projectId: run.projectId,
        projectName: run.projectId ? (projectNames.get(run.projectId) ?? null) : null,
        title: run.purpose,
        workKey: run.workKey,
        lastCompletedStep: `Automation triggered (${run.triggeredBy})`,
        blockerKind: isHeld ? "budget" : "conflict_queue",
        blockerKey: isHeld
          ? `automation-hold:${run.automationId}`
          : `automation-queue:${run.workKey}`,
        blocker: isHeld
          ? "Held by Usage budget"
          : "Waiting for execution slot / conflict clearance",
        clearedBy: isHeld ? "Owner approves budget or period resets" : "Blocking work finishes",
        autoResumes: !isHeld,
        actionRequired: isHeld,
        inboxItemId: null,
        since: run.startedAt,
      });
    }

    items.sort((a, b) => b.since.localeCompare(a.since));
    const groups = this.buildGroups(items);
    return {
      items,
      groups,
      actionRequiredCount: items.filter((i) => i.actionRequired).length,
      autoResumeCount: items.filter((i) => i.autoResumes).length,
    };
  }

  /**
   * Maintain a single grouped Inbox notice per shared outage (e.g. 10 runs blocked by one
   * connection outage -> 1 informational notice), auto-resolving when all blocked runs clear.
   * Never asks for owner action on transient outages.
   */
  syncOutageNotices(): void {
    const { groups } = this.snapshot();
    const activeKeys = new Map<string, WaitingOutageGroup>();
    for (const g of groups) {
      if (OUTAGE_KINDS.has(g.blockerKind) && g.blockerKey.startsWith("connection:")) {
        activeKeys.set(`${OUTAGE_NOTICE_PREFIX}${g.blockerKey}`, g);
      }
    }

    // Resolve notices whose outage cleared.
    const existing = [
      ...this.deps.inbox.list({ kinds: ["message"] }),
      ...this.deps.inbox.list({ kinds: ["message"], status: "dismissed" }),
    ];
    for (const item of existing) {
      if (item.id.startsWith(OUTAGE_NOTICE_PREFIX) && !activeKeys.has(item.id)) {
        const now = new Date().toISOString();
        this.deps.inbox.put({ ...item, status: "resolved", updatedAt: now, resolvedAt: now });
      }
    }

    // Create/update one notice per active outage group.
    for (const [id, group] of activeKeys) {
      const prev = this.deps.inbox.find(id);
      if (prev?.status === "dismissed") continue;
      const body = `${group.count} run${group.count === 1 ? "" : "s"} paused: ${group.blocker}. Resumes automatically when ${group.clearedBy}.`;
      const title = `Waiting on connection (${group.count} run${group.count === 1 ? "" : "s"})`;
      if (prev?.status === "open" && prev.body === body && prev.title === title) continue;
      const now = new Date().toISOString();
      this.deps.inbox.put({
        id,
        kind: "message",
        status: "open",
        priority: "low",
        notify: "factory",
        title,
        body,
        projectId: null,
        sessionId: null,
        threadId: null,
        itemId: null,
        requestId: null,
        issue: null,
        pr: null,
        automationRunId: null,
        createdAt: prev?.status === "open" ? prev.createdAt : now,
        updatedAt: now,
        resolvedAt: null,
        resolution: null,
      });
    }
  }

  private buildGroups(items: readonly WaitingRunEntry[]): WaitingOutageGroup[] {
    const byKey = new Map<string, WaitingRunEntry[]>();
    for (const item of items) {
      const list = byKey.get(item.blockerKey) ?? [];
      list.push(item);
      byKey.set(item.blockerKey, list);
    }
    const groups: WaitingOutageGroup[] = [];
    for (const [blockerKey, list] of byKey) {
      const first = list[0];
      if (!first) continue;
      groups.push({
        blockerKey,
        blockerKind: first.blockerKind,
        blocker: first.blocker,
        clearedBy: first.clearedBy,
        count: list.length,
        autoResumes: first.autoResumes,
        actionRequired: first.actionRequired,
        inboxItemId: first.inboxItemId,
        runIds: list.map((x) => x.id),
      });
    }
    return groups;
  }

  private fromPlanningRun(
    run: PlanningRun,
    projectNames: Map<string, string>,
    openInbox: readonly InboxItem[],
  ): WaitingRunEntry {
    const lastReport = run.reports.at(-1);
    const lastCompletedStep = lastReport
      ? `Planning ${lastReport.kind} report recorded`
      : "Planning run created";
    let blockerKind: WaitingBlockerKind = "other";
    let blockerKey = `planning:${run.id}`;
    let blocker = run.reason ?? `Planning stage ${run.stage} is ${run.status}`;
    let clearedBy = "Eligible model becomes available";
    let autoResumes = true;
    let actionRequired = false;
    let inboxItemId: string | null = null;

    if (run.status === "awaiting_approval") {
      blockerKind = "approval";
      blocker = "Waiting for owner approval of plan and budget";
      clearedBy = "Owner approves or revises plan in Inbox";
      autoResumes = false;
      actionRequired = true;
      inboxItemId = this.deps.inbox.find(planningApprovalInboxId(run.id))?.id ?? null;
    } else if (run.status === "waiting_budget") {
      blockerKind = "budget";
      blocker = run.reason ?? "Held by Usage budget";
      clearedBy = "Owner approves budget or period resets";
      autoResumes = false;
      actionRequired = true;
      inboxItemId = runBudgetCardId(openInbox, this.deps.repo, run);
    } else if (run.status === "waiting_model") {
      blockerKind =
        run.reason === "runner_disconnected" ? "runner_disconnected" : "model_unavailable";
      blockerKey =
        run.reason === "runner_disconnected"
          ? "runner:disconnected"
          : `planning-model:${run.reason ?? "no_eligible_model"}`;
      blocker = run.reason ?? "Waiting for an eligible read-only model";
      clearedBy =
        run.reason === "runner_disconnected"
          ? "Runner reconnects"
          : "Eligible read-only model becomes available";
      const notice = planningWaitId(run);
      inboxItemId = openInbox.find((i) => i.id === notice)?.id ?? null;
    } else if (run.status === "queued") {
      autoResumes = false;
      actionRequired = run.reason === "review_cycle_complete";
      clearedBy =
        run.reason === "review_cycle_complete"
          ? "Owner provides new evidence or resumes run"
          : "Retry or issue reconciliation succeeds";
    }

    return {
      id: `planning:${run.id}`,
      kind: "planning",
      entityId: run.id,
      projectId: run.projectId,
      projectName: projectNames.get(run.projectId) ?? null,
      title: `Planning: ${run.goal}`,
      workKey: `planning:${run.id}`,
      lastCompletedStep,
      blockerKind,
      blockerKey,
      blocker,
      clearedBy,
      autoResumes,
      actionRequired,
      inboxItemId,
      since: run.updatedAt,
    };
  }

  private fromTeamRun(
    run: TeamRun,
    projectNames: Map<string, string>,
    openInbox: readonly InboxItem[],
  ): WaitingRunEntry {
    const lastReport = run.reports.at(-1);
    const lastCompletedStep = lastReport
      ? `Step ${lastReport.stepId} (${lastReport.roleId}) completed`
      : "Team run created";
    let blockerKind: WaitingBlockerKind = "other";
    let blockerKey = `team:${run.id}`;
    let blocker = run.reason ?? `Team status: ${run.status}`;
    let clearedBy = "Eligible model becomes available";
    let autoResumes = true;
    let actionRequired = false;
    let inboxItemId: string | null = null;

    if (run.status === "awaiting_approval") {
      blockerKind = "approval";
      blocker = "Waiting for owner approval gate";
      clearedBy = "Owner approves in Inbox";
      autoResumes = false;
      actionRequired = true;
      inboxItemId = this.deps.inbox.find(teamApprovalInboxId(run.id))?.id ?? null;
    } else if (run.status === "waiting_permission") {
      blockerKind = "permission";
      blocker = run.reason ?? "Waiting for Vault grant";
      clearedBy = "Owner grants required Vault secret in Settings › Vault";
      autoResumes = true;
      actionRequired = true;
      inboxItemId = this.deps.inbox.find(`team-vault:${run.id}`)?.id ?? null;
    } else if (run.status === "waiting_budget") {
      blockerKind = "budget";
      blocker = run.reason ?? "Budget limit reached";
      clearedBy = "Owner raises team/usage budget or period resets";
      autoResumes = false;
      actionRequired = true;
      inboxItemId =
        this.deps.inbox.find(`team-budget:${run.id}`)?.id ??
        runBudgetCardId(openInbox, this.deps.repo, run);
    } else if (run.status === "waiting_model") {
      blockerKind =
        run.reason === "runner_disconnected" ? "runner_disconnected" : "model_unavailable";
      blockerKey =
        run.reason === "runner_disconnected"
          ? "runner:disconnected"
          : `team-model:${run.reason ?? "no_eligible_model"}`;
      blocker = run.reason ?? "Waiting for an eligible model";
      clearedBy =
        run.reason === "runner_disconnected"
          ? "Runner reconnects"
          : "Eligible model becomes available";
    } else if (run.status === "queued") {
      autoResumes = false;
      actionRequired = true;
      clearedBy = "Owner resumes queued team run";
    }

    return {
      id: `team:${run.id}`,
      kind: "team",
      entityId: run.id,
      projectId: run.projectId,
      projectName: projectNames.get(run.projectId) ?? null,
      title: `${run.definition.name}: ${run.goal}`,
      workKey: `team:${run.id}`,
      lastCompletedStep,
      blockerKind,
      blockerKey,
      blocker,
      clearedBy,
      autoResumes,
      actionRequired,
      inboxItemId,
      since: run.updatedAt,
    };
  }
}
