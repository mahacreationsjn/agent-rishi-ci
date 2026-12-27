import {
  type InboxItem,
  type NewEvent,
  type PlanningRun,
  type PlanningTask,
  planningApprovalInboxId,
  planningApprovalRevisionKey,
} from "@agent-rishi/contracts";
import type { InboxService } from "../inbox-service";
import { latest, modelStage, nextAutomaticCycle, planningReports } from "./planning-state";

const WAIT_PREFIX = "planning-wait:";

function taskLines(task: PlanningTask): string[] {
  return [
    `- ${task.title}`,
    ...task.description.split("\n").map((line) => `  ${line}`),
    ...task.acceptanceCriteria.map((entry) => `  - Done when: ${entry}`),
    ...(task.dependencies.length ? [`  - After: ${task.dependencies.join(", ")}`] : []),
  ];
}

export function planningApprovalNotice(inbox: InboxService, run: PlanningRun): NewEvent[] {
  const id = planningApprovalInboxId(run.id);
  const existing = inbox.find(id);
  if (run.status !== "awaiting_approval") {
    return existing?.status === "open" ? [inbox.closeEvent(existing, "resolved", null)] : [];
  }
  const plan = latest(run, "plan")?.report;
  const estimate = latest(run, "estimate")?.report;
  if (!plan || !estimate) return [];
  const body = [
    plan.goal,
    `Plan v${plan.planVersion} · Estimate v${estimate.estimateVersion}`,
    `Estimated USD ${estimate.estimatedRangeUsd.low}–${estimate.estimatedRangeUsd.high}. Requested cap USD ${estimate.requestedCapUsd}: a limit on the estimate. What the work spends counts against your budgets in Usage.`,
    // All of it goes out with the approval, so all of it is here.
    ...(run.workspaceOutput
      ? []
      : [
          `Approval opens these as issues in ${run.askedRepository ?? "the project's GitHub repository"}:`,
        ]),
    ...plan.tasks.flatMap(taskLines),
    ...plan.inScope.map((entry) => `In scope: ${entry}`),
    ...plan.outOfScope.map((entry) => `Out of scope: ${entry}`),
    ...plan.risks.map((risk) => `Risk: ${risk}`),
    ...estimate.assumptions.map((text) => `Assumption: ${text}`),
    ...(run.workspaceOutput ? ["Approval saves a Markdown plan to the workspace folder."] : []),
  ].join("\n");
  const item = notice(id, "planning_approval", "Approve planning work", body, run.projectId);
  item.requestId = planningApprovalRevisionKey(plan.planVersion, estimate.estimateVersion);
  return [
    { type: existing ? "inbox.updated" : "inbox.created", sessionId: null, payload: { item } },
  ];
}

/** Why a run stands still until the owner resumes it, in the words of the Inbox. */
const STOPPED: Record<string, string> = {
  review_cycle_complete: "The reviewer still asks for changes after every round it had.",
  revision_needs_evidence: "The planner's revision changed nothing the reviewer had asked for.",
  invalid_planning_report:
    "Its sessions gave no report the next step can read, also when asked again.",
  budget_scope_change: "The plan doesn't fit the budget target, also after it was revised.",
  planning_session_interrupted: "Its sessions kept breaking off.",
  planning_session_needs_input: "Its sessions kept asking for input.",
  planning_start_refused: "Its session could not start.",
  uncertain_planning_dispatch: "It isn't known whether its session started.",
  github_not_connected: "GitHub isn't connected, so the approved issues can't be opened.",
  planning_repository_changed: "The project's repository isn't the one you approved.",
  invalid_planning_issue: "An approved task is too long for a GitHub issue.",
  planning_document_failed: "The approved plan could not be saved to the workspace's plans folder.",
};

const RESUME =
  "Resume it on the project's Planning tab; what you write there under New evidence reaches the team.";

/** Why only the owner can move the run on, or null while it goes on by itself. */
export function planningStop(run: PlanningRun): string | null {
  if (run.status !== "queued" || !run.reason || nextAutomaticCycle(run)) return null;
  return STOPPED[run.reason] ?? null;
}

/** What the reviewer still wanted when its rounds were used up, for the owner to answer. */
export function openFindings(run: PlanningRun): string[] {
  if (run.reason !== "review_cycle_complete") return [];
  const findings = latest(run, "review")?.report.blockingFindings ?? [];
  return findings.slice(0, 5).map(({ reason }) => `- ${reason.slice(0, 300)}`);
}

/** One notice per run that only the owner can move on, closed once it goes on or ends. */
export function planningStoppedNotice(inbox: InboxService, run: PlanningRun): NewEvent[] {
  const id = `planning-stopped:${run.id}`;
  const existing = inbox.find(id);
  const why = planningStop(run);
  if (!why) {
    return existing?.status === "open" ? [inbox.closeEvent(existing, "resolved", null)] : [];
  }
  const stage = modelStage(run);
  const goal = run.goal.length > 200 ? `${run.goal.slice(0, 199)}…` : run.goal;
  const item = notice(
    id,
    "planning_model_wait",
    `Planning Team stopped${stage ? ` at the ${planningReports[stage].role.replace("-", " ")}` : ""}`,
    [goal, why, ...openFindings(run), RESUME].join("\n"),
    run.projectId,
  );
  return [
    { type: existing ? "inbox.updated" : "inbox.created", sessionId: null, payload: { item } },
  ];
}

/** What a run's new state puts in the Inbox, or closes there. */
export const planningNotices = (inbox: InboxService, run: PlanningRun): NewEvent[] => [
  ...planningApprovalNotice(inbox, run),
  ...planningStoppedNotice(inbox, run),
];

/** The notice a run waiting for a model is counted in; null when it isn't waiting for one. */
export function planningWaitId(run: PlanningRun): string | null {
  const stage = modelStage(run);
  if (!stage || run.status !== "waiting_model") return null;
  const reason = run.reason ?? "no_eligible_model";
  return `${WAIT_PREFIX}${planningReports[stage].role}:${reason}:${stage === "review" ? (run.planProvider ?? "") : ""}`;
}

export function syncPlanningWaitNotices(inbox: InboxService, runs: PlanningRun[]): void {
  const groups = new Map<string, { title: string; reason: string; count: number }>();
  for (const run of runs) {
    const stage = modelStage(run);
    const id = planningWaitId(run);
    if (!stage || !id) continue;
    const { role } = planningReports[stage];
    const reason = run.reason ?? "no_eligible_model";
    const group = groups.get(id) ?? {
      title: `Planning Team waiting for ${role}`,
      reason,
      count: 0,
    };
    groups.set(id, { ...group, count: group.count + 1 });
  }
  const kinds = ["planning_model_wait"] as const;
  for (const item of [...inbox.list({ kinds }), ...inbox.list({ kinds, status: "dismissed" })]) {
    if (item.id.startsWith(WAIT_PREFIX) && !groups.has(item.id)) {
      inbox.put({
        ...item,
        status: "resolved",
        updatedAt: new Date().toISOString(),
        resolvedAt: new Date().toISOString(),
      });
    }
  }
  for (const [id, { title, reason, count }] of groups) {
    const existing = inbox.find(id);
    if (existing?.status === "dismissed") continue;
    const body = [
      `${count} planning run${count === 1 ? "" : "s"} queued.`,
      reason === "runner_disconnected"
        ? "The runner is disconnected."
        : reason === "different_provider_required"
          ? "Reviewer needs an eligible provider other than Planner's."
          : "There is no eligible read-only model for this step.",
      "Work resumes when an eligible model is ready.",
    ].join(" ");
    if (existing?.status === "open" && existing.body === body) continue;
    inbox.put(
      notice(
        id,
        "planning_model_wait",
        title,
        body,
        null,
        existing?.status === "open" ? existing.createdAt : undefined,
      ),
    );
  }
}

function notice(
  id: string,
  kind: InboxItem["kind"],
  title: string,
  body: string,
  projectId: string | null,
  createdAt?: string,
): InboxItem {
  const now = new Date().toISOString();
  return {
    id,
    kind,
    status: "open",
    priority: "normal",
    notify: "needs_you",
    title,
    body,
    projectId,
    sessionId: null,
    threadId: null,
    itemId: null,
    requestId: null,
    issue: null,
    pr: null,
    automationRunId: null,
    createdAt: createdAt ?? now,
    updatedAt: now,
    resolvedAt: null,
    resolution: null,
  };
}
