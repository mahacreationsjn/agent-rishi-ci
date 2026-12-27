import type { PlanningRun } from "@agent-rishi/contracts";
import type { EventStore } from "../../events/store";
import { safely } from "../errors";
import type { NoticeDraft } from "../orchestration/notices";
import { openFindings, planningStop } from "./planning-inbox";
import { latest } from "./planning-state";

/** What became of a run its asker should hear of; null while the team is at work. */
function news(run: PlanningRun): { key: string; title: string; note: string } | null {
  if (run.status === "awaiting_approval") {
    const plan = latest(run, "plan")?.report;
    const estimate = latest(run, "estimate")?.report;
    if (!plan || !estimate) return null;
    const { low, high } = estimate.estimatedRangeUsd;
    return {
      key: `approval:${plan.planVersion}:${estimate.estimateVersion}`,
      title: "A plan waits for the user's approval",
      note: `The plan is ready: ${plan.tasks.length} task(s) (${plan.tasks.map((t) => t.title).join("; ")}), estimated USD ${low}–${high}. The user approves or changes it in the Inbox: tell them. Nothing else to do until then.`,
    };
  }
  if (run.status === "completed") {
    const issues = latest(run, "issues")?.report.issues ?? [];
    const where = run.workspaceOutput?.path
      ? `saved as ${run.workspaceOutput.path}`
      : `opened as ${issues.map((i) => `#${i.issueNumber}`).join(", ")}`;
    return {
      key: "completed",
      title: "An approved plan is in place",
      note: `The user approved the plan and it was ${where}.`,
    };
  }
  const why = planningStop(run);
  return why
    ? {
        key: `stopped:${run.reports.length}:${run.reason}`,
        title: "The Planning Team stopped",
        note: [
          why,
          ...openFindings(run),
          "The user can answer and resume it on the project's Planning tab: tell them.",
        ].join("\n"),
      }
    : null;
}

/**
 * The notice for whoever asked for a run, once per thing that happened: a request the
 * orchestrator passed on goes back to it (the project manager sees it with its next turn), any
 * other wakes the project manager. Without it each looked again every few minutes, or never.
 */
export function planningNews(run: PlanningRun): { notice: NoticeDraft; wake: boolean }[] {
  const what = run.askedBy && news(run);
  if (!run.askedBy || !what) return [];
  const { sessionId, reportTo } = run.askedBy;
  const goal = run.goal.length > 200 ? `${run.goal.slice(0, 199)}…` : run.goal;
  const to = (target: "pm" | "orchestrator", wake: boolean) => ({
    wake,
    notice: {
      id: `planning-news:${target}:${run.id}:${what.key}`,
      type: "reminder" as const,
      projectId: run.projectId,
      target,
      sessionId: null,
      title: what.title,
      data: { note: `Planning run ${run.id} ("${goal}"). ${what.note}`, requestedBy: sessionId },
    },
  });
  return reportTo === "orchestrator"
    ? [to("orchestrator", true), to("pm", false)]
    : [to("pm", true)];
}

/** Pass each run's news on as it happens (`planningNews`); a notice already sent stays one. */
export function passOnPlanningNews(
  store: Pick<EventStore, "subscribe">,
  orchestration: { notify(notice: NoticeDraft, wake: boolean): unknown },
  log?: (message: string) => void,
): void {
  store.subscribe((events) => {
    for (const e of events) {
      if (e.type !== "planning_run.updated") continue;
      for (const { notice, wake } of planningNews((e.payload as { run: PlanningRun }).run)) {
        // Not inside the append that is telling us.
        setImmediate(() =>
          safely("planning news", log, () => {
            orchestration.notify(notice, wake);
          }),
        );
      }
    }
  });
}
