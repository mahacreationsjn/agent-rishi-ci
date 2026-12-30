import {
  type TeamBudgetRaise,
  type TeamRun,
  teamRoleLimit,
  teamSharedLine,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { toast } from "sonner";
import { SectionLabel } from "@/components/common/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useClient } from "@/lib/api";
import { citationsText, reportContextText, reportModelText, teamRunReason } from "./team-run-words";

export function TeamsPanel({ projectId }: { projectId: string }) {
  const id = useId();
  const client = useClient();
  const cache = useQueryClient();
  const key = ["team-runs", projectId];
  const catalog = useQuery({
    queryKey: ["team-definitions", projectId],
    queryFn: () => client.teams.catalog(projectId),
  });
  const runs = useQuery({
    queryKey: key,
    queryFn: () => client.teams.list(projectId),
    refetchInterval: (query) =>
      query.state.data?.some(({ status }) => status !== "completed" && status !== "cancelled")
        ? 5_000
        : false,
  });
  const [selected, setSelected] = useState("");
  const [goal, setGoal] = useState("");
  const start = useMutation({
    mutationFn: () => client.teams.start(projectId, selected, { goal: goal.trim() }),
    onSuccess: (run) => {
      setGoal("");
      // What isn't committed is easily forgotten, and no role will see it.
      if (run.code?.uncommitted) toast.info("Team started", { description: teamSharedLine(run) });
      void cache.invalidateQueries({ queryKey: key });
    },
    onError: (error) => toast.error("Couldn't start the team", { description: error.message }),
  });
  const definitions = catalog.data?.teams ?? [];
  const error = catalog.error ?? runs.error;
  return (
    <section aria-label="Project teams" className="space-y-3">
      <SectionLabel>Project teams</SectionLabel>
      {error && (
        <p role="status" className="text-xs text-status-failed">
          {error.message}
        </p>
      )}
      {!catalog.isPending && !error && definitions.length === 0 && (
        <p className="text-xs text-muted-foreground">
          Add a team YAML file in .agent-rishi/teams to run it here.
        </p>
      )}
      {definitions
        .filter((entry) => entry.unavailable)
        .map(({ definition, unavailable }) => (
          <p className="text-xs text-muted-foreground" key={definition.id}>
            {definition.name} · {unavailable}
          </p>
        ))}
      {catalog.data?.errors.map(({ origin, message }) => (
        <p
          className="text-xs text-status-failed"
          key={`${origin.source}:${origin.file}:${message}`}
        >
          {origin.file} · {message}
        </p>
      ))}
      {definitions.some(({ unavailable }) => !unavailable) && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (selected && goal.trim()) start.mutate();
          }}
        >
          <label htmlFor={`${id}-team`} className="space-y-1 text-xs">
            <span>Team</span>
            <select
              id={`${id}-team`}
              className="block h-9 rounded-md border border-input bg-background px-2"
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
              required
            >
              <option value="">Select a team</option>
              {definitions
                .filter((entry) => !entry.unavailable)
                .map(({ definition }) => (
                  <option key={definition.id} value={definition.id}>
                    {definition.name}
                  </option>
                ))}
            </select>
          </label>
          <label htmlFor={`${id}-goal`} className="min-w-48 flex-1 space-y-1 text-xs">
            <span>Goal</span>
            <Input
              id={`${id}-goal`}
              value={goal}
              maxLength={12_000}
              onChange={(event) => setGoal(event.target.value)}
              required
            />
          </label>
          <Button type="submit" disabled={start.isPending || !selected || !goal.trim()}>
            Start team
          </Button>
        </form>
      )}
      {runs.data?.map((run) => (
        <TeamRunRow key={run.id} run={run} />
      ))}
    </section>
  );
}

const status: Record<TeamRun["status"], string> = {
  ready: "Ready",
  running: "Running",
  waiting_model: "Waiting for a model",
  waiting_permission: "Waiting for a Vault grant",
  waiting_budget: "Held by budget",
  queued: "Queued",
  awaiting_approval: "Awaiting owner approval",
  completed: "Completed",
  cancelled: "Cancelled",
};

function TeamRunRow({ run }: { run: TeamRun }) {
  const client = useClient();
  const cache = useQueryClient();
  const id = useId();
  const [context, setContext] = useState("");
  const [amount, setAmount] = useState("");
  const [scope, setScope] = useState("");
  const refresh = () => void cache.invalidateQueries({ queryKey: ["team-runs", run.projectId] });
  const resume = useMutation({
    mutationFn: () =>
      client.teams.resume(run.id, context.trim() ? { context: context.trim() } : {}),
    onSuccess: refresh,
    onError: (error) => toast.error("Couldn't resume the team", { description: error.message }),
  });
  const raise = useMutation({
    mutationFn: (change: TeamBudgetRaise) => client.teams.raise(run.id, change),
    onSuccess: () => {
      setAmount("");
      refresh();
    },
    onError: (error) => toast.error("Couldn't raise the limit", { description: error.message }),
  });
  const limits = [
    ...(run.definition.budget
      ? [{ key: "run", text: `Team run ($${run.runLimitUsd ?? run.definition.budget.limitUsd})` }]
      : []),
    ...run.roles.flatMap((role) =>
      role.budget
        ? [
            {
              key: role.id,
              text: `${role.name} ($${teamRoleLimit(run, role.id)})`,
            },
          ]
        : [],
    ),
  ];
  const reason = teamRunReason(run);
  const shared = teamSharedLine(run);

  return (
    <details className="rounded-xl border border-border px-4 py-3">
      <summary className="cursor-pointer text-sm">
        <span className="font-medium">
          {run.definition.name} · {run.goal}
        </span>
        <span className="ml-2 text-xs text-muted-foreground">{status[run.status]}</span>
      </summary>
      <div className="mt-3 space-y-3 text-xs">
        <p className="text-muted-foreground">Run ID {run.id}</p>
        {shared && <p className="text-muted-foreground">{shared}</p>}
        {reason && <p className="text-muted-foreground">{reason}</p>}
        {run.status === "awaiting_approval" && <p>Open Inbox to answer the approval.</p>}
        {run.status === "queued" && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              resume.mutate();
            }}
          >
            <label htmlFor={`${id}-context`} className="min-w-48 flex-1 space-y-1">
              <span>New context (optional)</span>
              <Input
                id={`${id}-context`}
                value={context}
                maxLength={12_000}
                onChange={(event) => setContext(event.target.value)}
              />
            </label>
            <Button size="sm" type="submit" disabled={resume.isPending}>
              Resume
            </Button>
          </form>
        )}
        {run.status === "waiting_budget" && reason?.startsWith("Declared ") && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (scope && Number(amount) > 0)
                raise.mutate({
                  ...(scope === "run" ? {} : { roleId: scope }),
                  limitUsd: Number(amount),
                });
            }}
          >
            <label htmlFor={`${id}-scope`} className="space-y-1">
              <span>Limit</span>
              <select
                id={`${id}-scope`}
                className="block h-8 rounded-md border border-input bg-background px-2"
                value={scope}
                onChange={(event) => setScope(event.target.value)}
                required
              >
                <option value="">Select a limit</option>
                {limits.map(({ key, text }) => (
                  <option key={key} value={key}>
                    {text}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor={`${id}-amount`} className="space-y-1">
              <span>New limit (USD)</span>
              <Input
                id={`${id}-amount`}
                className="h-8 w-28"
                type="number"
                min="0.01"
                step="any"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                required
              />
            </label>
            <Button
              size="sm"
              type="submit"
              disabled={raise.isPending || !scope || !(Number(amount) > 0)}
            >
              Raise budget
            </Button>
          </form>
        )}
        {run.reports.map((report) => (
          <details key={report.id}>
            <summary className="cursor-pointer text-muted-foreground">
              {report.stepId} · {report.roleId} · {report.provider}
              {report.model && ` · ${reportModelText(report.model)}`}
              {citationsText(report.fields) && ` · ${citationsText(report.fields)}`}
              {report.context &&
                reportContextText(report.context) &&
                ` · ${reportContextText(report.context)}`}
            </summary>
            <Link
              to="/sessions/$sessionId"
              params={{ sessionId: report.sessionId }}
              className="mt-1 inline-block underline"
            >
              Open role session
            </Link>
            <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap rounded bg-muted p-2">
              {JSON.stringify(report.fields, null, 2)}
            </pre>
          </details>
        ))}
      </div>
    </details>
  );
}
