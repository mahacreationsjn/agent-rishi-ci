import { createHash, randomUUID } from "node:crypto";
import { PlanningIssueReport, type PlanningRun, type PlanningTask } from "@agent-rishi/contracts";
import type { GithubService } from "../github/github-service";
import { latest } from "./planning-state";

export type PlanningGithub = Pick<GithubService, "createIssue" | "findIssueByMarker">;

export function taskMarker(runId: string, taskKey: string): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([runId, taskKey]))
    .digest("hex");
  return `<!-- agent-rishi:planning:${hash} -->`;
}

export function currentApproval(run: PlanningRun): boolean {
  const plan = latest(run, "plan");
  const estimate = latest(run, "estimate");
  return Boolean(
    run.stage === "issues" &&
      run.approval &&
      run.approvedRepository &&
      plan &&
      estimate &&
      run.approval.planVersion === plan.report.planVersion &&
      run.approval.planVersion === estimate.report.planVersion &&
      run.approval.estimateVersion === estimate.report.estimateVersion &&
      !estimate.report.scopeChangeRequired &&
      run.approval.approvedCapUsd >= estimate.report.estimatedRangeUsd.high &&
      run.approval.approvedCapUsd <= estimate.report.requestedCapUsd,
  );
}

export function nextTask(run: PlanningRun): PlanningTask | undefined {
  const tasks = latest(run, "plan")?.report.tasks ?? [];
  const issued = new Set(latest(run, "issues")?.report.issues.map((issue) => issue.taskKey));
  if (run.claimedTask) return tasks.find(({ taskKey }) => taskKey === run.claimedTask);
  return tasks.find(
    ({ taskKey, dependencies }) =>
      !issued.has(taskKey) && dependencies.every((key) => issued.has(key)),
  );
}

export function issueBody(run: PlanningRun, task: PlanningTask): string {
  const receipts = latest(run, "issues")?.report.issues ?? [];
  const links = task.dependencies.map(
    (key) => `- #${receipts.find(({ taskKey }) => taskKey === key)?.issueNumber}`,
  );
  const safe = (text: string) =>
    text.replace(/<!--\s*agent-rishi:planning:/gi, "&lt;!-- agent-rishi:planning:");
  const estimate = latest(run, "estimate")?.report;
  const choice = estimate?.modelPlan.find((entry) => entry.taskKey === task.taskKey);
  const cost = estimate?.costByTaskUsd.find((entry) => entry.taskKey === task.taskKey);
  return [
    safe(task.description),
    ["## Acceptance criteria", ...task.acceptanceCriteria.map((entry) => `- ${safe(entry)}`)].join(
      "\n",
    ),
    ...(links.length ? [["## Dependencies", ...links].join("\n")] : []),
    ...(choice && cost
      ? [`## Planning estimate\nModel: ${safe(choice.model)}. Estimated cost: USD ${cost.costUsd}.`]
      : []),
    taskMarker(run.id, task.taskKey),
  ].join("\n\n");
}

type Receipt = { issueNumber: number; url: string };
export function recordIssue(run: PlanningRun, receipt?: Receipt): PlanningRun {
  const plan = latest(run, "plan");
  const estimate = latest(run, "estimate");
  const previous = latest(run, "issues");
  if (!plan || !estimate || !run.approval) throw new Error("Missing approved planning inputs");
  const issues = [...(previous?.report.issues ?? [])];
  if (receipt && run.claimedTask) issues.push({ ...receipt, taskKey: run.claimedTask });
  const issued = new Set(issues.map(({ taskKey }) => taskKey));
  const pendingTasks = plan.report.tasks
    .filter(({ taskKey }) => !issued.has(taskKey))
    .map((task) => ({
      taskKey: task.taskKey,
      reason:
        task.taskKey === run.claimedTask
          ? "awaiting_reconciliation"
          : task.dependencies.some((key) => !issued.has(key))
            ? "waiting_dependency"
            : "not_created",
    }));
  const report = PlanningIssueReport.parse({
    approvalId: run.approval.id,
    planVersion: plan.report.planVersion,
    issues,
    pendingTasks,
  });
  const next = {
    ...run,
    claimedTask: receipt ? null : run.claimedTask,
    status: pendingTasks.length ? run.status : ("completed" as const),
  };
  if (previous && JSON.stringify(previous.report) === JSON.stringify(report)) return next;
  const id = randomUUID();
  return {
    ...next,
    reports: [
      ...run.reports,
      {
        id,
        runId: run.id,
        projectId: run.projectId,
        stepId: run.approval.id,
        roleId: "task-manager",
        schemaVersion: 1,
        kind: "issues",
        inputReportIds: [plan.id, estimate.id, ...(previous ? [previous.id] : [])],
        recordedAt: new Date().toISOString(),
        report,
      },
    ],
  };
}
