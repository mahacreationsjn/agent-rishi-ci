import type { PlanningRun } from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";
import { SectionLabel } from "@/components/common/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useClient } from "@/lib/api";
import { platform } from "@/lib/platform";

const statusText: Record<PlanningRun["status"], string> = {
  ready: "Ready",
  running: "Running",
  waiting_model: "Waiting for a model",
  waiting_budget: "Held by Usage budget",
  queued: "Queued",
  awaiting_approval: "Awaiting approval",
  completed: "Completed",
  cancelled: "Cancelled",
};
const stageText: Record<PlanningRun["stage"], string> = {
  research: "Researcher",
  plan: "Planner",
  review: "Reviewer",
  estimate: "Budget Estimator",
  approval: "Owner approval",
  issues: "Task Manager",
  document: "Workspace plan",
};
const reasons: Record<string, string> = {
  review_cycle_complete: "Review cycle finished. Resume when you want the team to try again.",
  revision_needs_evidence: "This revision needs a substantive change or new evidence.",
  waiting_for_evidence: "Research is needed to resolve the review findings.",
  awaiting_issue_reconciliation: "Checking GitHub for a previous write before continuing.",
  planning_repository_changed: "Waiting for the GitHub repository included in the approval.",
  invalid_planning_report: "The session did not return a valid report.",
  budget_scope_change: "The revised scope still exceeds the target. Add context before resuming.",
  planning_session_interrupted: "The role session was interrupted.",
  planning_session_needs_input: "The role session asked for input.",
  planning_start_refused: "The role session could not start.",
  github_not_connected: "Connect GitHub before retrying issue creation.",
  invalid_planning_issue: "The approved task exceeds GitHub issue limits.",
  planning_document_failed:
    "The approved plan could not be saved. Check the workspace's plans folder and retry.",
};

export function PlanningPanel({
  projectId,
  plainWorkspace = false,
}: {
  projectId: string;
  plainWorkspace?: boolean;
}) {
  const client = useClient();
  const cache = useQueryClient();
  const id = useId();
  const key = ["planning", "project", projectId];
  const runs = useQuery({
    queryKey: key,
    queryFn: () => client.planning.list(projectId),
    refetchInterval: (query) =>
      query.state.data?.some(({ status }) => status !== "completed" && status !== "cancelled")
        ? 5_000
        : false,
  });
  const [goal, setGoal] = useState("");
  const [target, setTarget] = useState("");
  const start = useMutation({
    mutationFn: () =>
      client.planning.start(projectId, {
        goal: goal.trim(),
        ...(target.trim() ? { targetBudgetUsd: Number(target) } : {}),
      }),
    onSuccess: () => {
      setGoal("");
      setTarget("");
      void cache.invalidateQueries({ queryKey: key });
    },
    onError: (error) =>
      toast.error("Couldn't start the Planning Team", { description: error.message }),
  });
  return (
    <section aria-label="Planning Team" className="space-y-3">
      <SectionLabel>Planning Team</SectionLabel>
      {plainWorkspace && (
        <p className="text-xs text-muted-foreground">
          Approved plans are saved as Markdown in this workspace's plans folder.
        </p>
      )}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (goal.trim()) start.mutate();
        }}
      >
        <label htmlFor={`${id}-goal`} className="min-w-48 flex-1 space-y-1 text-xs">
          <span>Goal</span>
          <Input
            id={`${id}-goal`}
            value={goal}
            onChange={(event) => setGoal(event.target.value)}
            maxLength={12_000}
            required
          />
        </label>
        <label htmlFor={`${id}-target`} className="space-y-1 text-xs">
          <span>Budget target (USD, optional)</span>
          <Input
            id={`${id}-target`}
            className="w-36"
            type="number"
            min={0}
            step="any"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
          />
        </label>
        <Button type="submit" disabled={!goal.trim() || start.isPending}>
          Start planning
        </Button>
      </form>
      {runs.isError && (
        <p role="status" className="text-xs text-status-failed">
          {runs.error.message}
        </p>
      )}
      {runs.data?.map((run) => (
        <RunRow key={run.id} run={run} />
      ))}
    </section>
  );
}

function RunRow({ run }: { run: PlanningRun }) {
  const client = useClient();
  const cache = useQueryClient();
  const id = useId();
  const [evidence, setEvidence] = useState("");
  const resume = useMutation({
    mutationFn: () =>
      client.planning.resume(run.id, evidence.trim() ? { evidence: evidence.trim() } : {}),
    onSuccess: () => {
      setEvidence("");
      void cache.invalidateQueries({ queryKey: ["planning", "project", run.projectId] });
    },
    onError: (error) => toast.error("Couldn't resume planning", { description: error.message }),
  });
  const issues = run.reports.findLast((report) => report.kind === "issues")?.report.issues ?? [];
  return (
    <details className="rounded-xl border border-border px-4 py-3">
      <summary className="cursor-pointer text-sm">
        <span className="font-medium">{run.goal}</span>
        <span className="ml-2 text-xs text-muted-foreground">
          {stageText[run.stage]} · {statusText[run.status]}
        </span>
      </summary>
      <div className="mt-3 space-y-3 text-xs">
        {run.reason && reasons[run.reason] && (
          <p className="text-muted-foreground">{reasons[run.reason]}</p>
        )}
        {run.status === "awaiting_approval" && (
          <p className="text-muted-foreground">
            Open Inbox to answer the plan and budget approval.
          </p>
        )}
        {run.workspaceOutput?.path && (
          <p className="text-muted-foreground">
            Saved in <code className="select-all">{run.workspaceOutput.path}</code>
          </p>
        )}
        {issues.map((issue) => (
          <Button
            key={issue.taskKey}
            size="sm"
            variant="outline"
            onClick={() => platform.openExternal(issue.url)}
          >
            #{issue.issueNumber} {issue.taskKey}
          </Button>
        ))}
        {run.status === "queued" && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              resume.mutate();
            }}
          >
            {run.stage !== "issues" && run.stage !== "document" && (
              <label htmlFor={`${id}-evidence`} className="min-w-48 flex-1 space-y-1">
                <span>New evidence (optional)</span>
                <Input
                  id={`${id}-evidence`}
                  value={evidence}
                  maxLength={12_000}
                  onChange={(event) => setEvidence(event.target.value)}
                />
              </label>
            )}
            <Button size="sm" type="submit" disabled={resume.isPending}>
              {run.stage === "document"
                ? "Retry save"
                : run.claimedTask
                  ? "Check GitHub now"
                  : "Resume"}
            </Button>
          </form>
        )}
        {run.reports.map((report) => (
          <details key={report.id}>
            <summary className="cursor-pointer text-muted-foreground">
              {report.roleId} · {new Date(report.recordedAt).toLocaleString()}
            </summary>
            <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap rounded bg-muted p-2">
              {JSON.stringify(report.report, null, 2)}
            </pre>
          </details>
        ))}
      </div>
    </details>
  );
}
