import {
  type BudgetCreate,
  type BudgetStatus,
  type Role,
  totalBudgetHeld,
  type UsageBudget,
} from "@agent-rishi/contracts";
import { useQuery } from "@tanstack/react-query";
import { BellRing, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { NumberField } from "@/components/common/number-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useClient } from "@/lib/api";
import { formatHeldCounts } from "@/lib/held-text";
import { useSnapshot } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useBudgetChange, useBudgets, useUsageSettings } from "./api";
import { money } from "./format";

const STATE_BAR: Record<BudgetStatus["state"], string> = {
  ok: "bg-status-done",
  warning: "bg-status-waiting",
  exceeded: "bg-status-failed",
};
const STATE_TEXT: Record<BudgetStatus["state"], string> = {
  ok: "On track",
  warning: "Near the limit",
  exceeded: "Over the limit",
};
const ROLE_NAMES: Record<Role, string> = {
  orchestrator: "Orchestrator",
  pm: "Project manager",
  agent: "Agent",
};
/** The CLIs whose own sign-in a budget can name (`sign-in:<cli>`). */
const SIGN_INS: Record<string, string> = {
  claude: "Claude sign-in",
  codex: "Codex sign-in",
  opencode: "OpenCode sign-in",
  cursor: "Cursor sign-in",
  gemini: "Gemini CLI sign-in",
  antigravity: "Antigravity CLI sign-in",
};

/** Names a budget's scope is shown with. */
interface Names {
  project(id: string | null): string;
  connection(key: string): string;
}

/** A budget's scope in words: "Shop · Project manager · Sarvam AI · each session". */
export function budgetScope(budget: UsageBudget, names: Names): string {
  const parts = [names.project(budget.projectId)];
  if (budget.role) parts.push(ROLE_NAMES[budget.role]);
  if (budget.connection) parts.push(names.connection(budget.connection));
  if (budget.teamId) parts.push(`Team ${budget.teamId}`);
  if (budget.teamRunId) parts.push(`Team run ${budget.teamRunId.slice(0, 8)}`);
  if (budget.perRun) parts.push("each session");
  return parts.join(" · ");
}

function BudgetRow({
  status,
  scope,
  enforced,
  busy,
  onStop,
  onDelete,
}: {
  status: BudgetStatus;
  scope: string;
  enforced: boolean;
  busy: boolean;
  onStop: (stop: boolean) => void;
  onDelete: () => void;
}) {
  const { budget, spentUsd, percent, state } = status;
  const heldSummary = totalBudgetHeld(status.held) > 0 ? formatHeldCounts(status.held) : null;
  const baseLabel = status.stopping
    ? "Stopped"
    : enforced && status.allowed
      ? "Allowed for this period"
      : STATE_TEXT[state];
  const label = heldSummary ? `${baseLabel} · ${heldSummary}` : baseLabel;
  return (
    <div className="space-y-1.5 py-3" data-testid="budget-row">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium">{scope}</span>
        <span className="text-muted-foreground">
          · {budget.period === "daily" ? "per day" : "per month"} · alert at {budget.warnAtPercent}%
        </span>
        <span
          className={cn(
            "ml-auto text-2xs",
            state === "ok" && !status.stopping
              ? "text-muted-foreground"
              : "font-medium text-foreground",
          )}
        >
          {label}
        </span>
        <span className="flex items-center gap-1 text-2xs text-muted-foreground">
          <Switch
            size="sm"
            checked={budget.stop}
            disabled={busy}
            onCheckedChange={onStop}
            aria-label={`Stop work at the limit: ${scope}`}
          />
          Stop
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`Delete ${scope} budget`}
          onClick={onDelete}
          disabled={busy}
        >
          <Trash2 />
        </Button>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full", STATE_BAR[state])}
          style={{ width: `${Math.min(100, percent)}%` }}
        />
      </div>
      <div className="text-2xs text-muted-foreground tabular-nums">
        {budget.perRun ? "Most by one session: " : ""}
        {money(spentUsd)} of {money(budget.limitUsd)} ({Math.round(percent)}%)
        {budget.stop && !enforced && " · Stop enforcement is disabled"}
      </div>
      {budget.perRun &&
        status.runs.some((r) => r.stopping || (r.held && totalBudgetHeld(r.held) > 0)) && (
          <ul className="space-y-0.5 pt-0.5 text-2xs text-muted-foreground">
            {status.runs
              .filter((r) => r.stopping || (r.held && totalBudgetHeld(r.held) > 0))
              .map((r) => {
                const runHeld = formatHeldCounts(r.held);
                return (
                  <li
                    key={r.sessionId}
                    className="flex flex-wrap items-center gap-1.5 tabular-nums"
                  >
                    <span className="font-mono">{r.sessionId}</span>
                    <span>
                      · {money(r.spentUsd)} ({r.stopping ? "Stopped" : STATE_TEXT[r.state]})
                    </span>
                    {runHeld && <span>· {runHeld}</span>}
                  </li>
                );
              })}
          </ul>
        )}
    </div>
  );
}

/**
 * Daily and monthly budgets (§8): over everything, a project, a role, a connection or each
 * session. Each alerts in the inbox. With Stop enabled, reaching the limit holds new work in
 * that budget's scope while server enforcement is on (F10b).
 */
export function BudgetsPanel() {
  const client = useClient();
  const budgets = useBudgets();
  const settings = useUsageSettings();
  const change = useBudgetChange();
  // Undefined until the snapshot loads: a budget's project isn't "deleted" before then (#400).
  const projects = useSnapshot().data?.projects;
  const connections = useQuery({
    queryKey: ["connections"],
    queryFn: () => client.connections.list(),
  });
  const videoConnections = useQuery({
    queryKey: ["video-connections", "budget"],
    queryFn: () => client.video.connections(),
  });
  const [adding, setAdding] = useState(false);
  const [projectId, setProjectId] = useState("all");
  const [role, setRole] = useState<string>("any");
  const [connection, setConnection] = useState<string>("any");
  const [period, setPeriod] = useState<UsageBudget["period"]>("daily");
  const [limit, setLimit] = useState(25);
  const [warnAtPercent, setWarn] = useState(80);
  const [perRun, setPerRun] = useState(false);
  const [teamId, setTeamId] = useState("");
  const [teamRunId, setTeamRunId] = useState("");
  const [stop, setStop] = useState(true);

  const loaded = Boolean(settings.data);
  const enforced = settings.data?.enforced ?? false;
  // A row's change is made on the revision its budgets were read at (one snapshot with them); a
  // change made elsewhere meanwhile is refused.
  const revision = budgets.data?.revision;
  const names: Names = {
    project: (id) =>
      !id
        ? "All projects"
        : !projects
          ? "…"
          : (projects.find((p) => p.id === id)?.name ?? "Deleted project"),
    connection: (key) =>
      key.startsWith("connection:")
        ? (connections.data?.find((c) => `connection:${c.id}` === key)?.name ??
          videoConnections.data?.find((c) => `connection:video-${c.id}` === key)?.label ??
          (connections.data && videoConnections.data ? "Removed connection" : "…"))
        : (SIGN_INS[key.slice("sign-in:".length)] ?? key),
  };

  const run = (input: Parameters<typeof change.mutate>[0], message: string, after?: () => void) =>
    change.mutate(input, {
      onSuccess: () => {
        toast.success(message);
        after?.();
      },
      onError: (e) => toast.error("Not saved", { description: e.message }),
    });

  const add = () => {
    if (!(limit > 0)) {
      toast.error("Enter a limit above $0");
      return;
    }
    const budget: BudgetCreate = {
      projectId: projectId === "all" ? null : projectId,
      role: role === "any" ? null : (role as Role),
      connection: connection === "any" ? null : connection,
      ...(teamId.trim() ? { teamId: teamId.trim() } : {}),
      ...(teamRunId.trim() ? { teamRunId: teamRunId.trim() } : {}),
      period,
      limitUsd: limit,
      warnAtPercent,
      perRun,
      stop,
      enabled: true,
    };
    // The form stays until the server took the budget, so a refusal can be corrected.
    run({ add: budget }, "Budget added", () => setAdding(false));
  };

  const list = budgets.data?.budgets ?? [];
  return (
    <div className="rounded-xl border border-border bg-card px-4 py-3">
      <div className="flex items-center gap-2">
        <BellRing className="size-4 text-muted-foreground" />
        <h3 className="text-sm font-medium">Budgets and alerts</h3>
        {!adding && (
          <Button
            variant="outline"
            size="xs"
            className="ml-auto"
            onClick={() => setAdding(true)}
            disabled={!loaded}
          >
            <Plus /> Add budget
          </Button>
        )}
      </div>
      <p className="mt-1 text-2xs text-muted-foreground">
        Crossing the alert level or the limit puts an item in your inbox and sends a notification.
        {enforced
          ? " With Stop, reaching the limit holds new sessions and messages in its scope until you raise it, allow the rest of the period, or the next period begins."
          : " Stop enforcement is disabled for this server."}{" "}
        Factory limits enforce the same figures.
      </p>
      {budgets.data && list.length === 0 && !adding && (
        <p className="py-4 text-xs text-muted-foreground">No budgets yet.</p>
      )}
      <div className="divide-y divide-border">
        {list.map((s) => {
          const scope = budgetScope(s.budget, names);
          return (
            <BudgetRow
              key={s.budget.id}
              status={s}
              scope={scope}
              enforced={enforced}
              busy={change.isPending}
              onStop={(next) =>
                revision !== undefined &&
                run(
                  { update: { id: s.budget.id, patch: { stop: next }, revision } },
                  !next
                    ? "This budget only alerts"
                    : enforced
                      ? "This budget stops work at its limit"
                      : "Saved. Stop enforcement is disabled for this server.",
                )
              }
              onDelete={() =>
                revision !== undefined &&
                run({ remove: { id: s.budget.id, revision } }, "Budget removed")
              }
            />
          );
        })}
      </div>
      {adding && (
        <div className="mt-3 space-y-2 border-t border-border pt-3 text-xs">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
            <Select value={projectId} onValueChange={setProjectId}>
              <SelectTrigger size="sm" aria-label="Project" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All projects</SelectItem>
                {projects?.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={role} onValueChange={setRole}>
              <SelectTrigger size="sm" aria-label="Role" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="any">Every role</SelectItem>
                {(Object.keys(ROLE_NAMES) as Role[]).map((r) => (
                  <SelectItem key={r} value={r}>
                    {ROLE_NAMES[r]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={connection} onValueChange={setConnection}>
              <SelectTrigger size="sm" aria-label="Connection" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="any">Every connection</SelectItem>
                {connections.data?.map((c) => (
                  <SelectItem key={c.id} value={`connection:${c.id}`}>
                    {c.name}
                  </SelectItem>
                ))}
                {videoConnections.data?.map((engine) => (
                  <SelectItem key={engine.id} value={`connection:video-${engine.id}`}>
                    {engine.label}
                  </SelectItem>
                ))}
                {Object.entries(SIGN_INS).map(([cli, label]) => (
                  <SelectItem key={cli} value={`sign-in:${cli}`}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              aria-label="Team ID (optional)"
              placeholder="Team ID (optional)"
              value={teamId}
              onChange={(event) => setTeamId(event.target.value)}
            />
            <Input
              aria-label="Team run ID (optional)"
              placeholder="Team run ID (optional)"
              value={teamRunId}
              onChange={(event) => setTeamRunId(event.target.value)}
            />
            <Select value={period} onValueChange={(v) => setPeriod(v as UsageBudget["period"])}>
              <SelectTrigger size="sm" aria-label="Period" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="daily">Per day</SelectItem>
                <SelectItem value="monthly">Per month</SelectItem>
              </SelectContent>
            </Select>
            <NumberField
              aria-label="Limit in USD"
              decimal
              min={0}
              className="h-7"
              value={limit}
              onChange={setLimit}
              placeholder="Limit $"
            />
            <NumberField
              aria-label="Alert at percent"
              min={1}
              max={100}
              className="h-7"
              value={warnAtPercent}
              onChange={setWarn}
              placeholder="Alert %"
            />
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <span className="flex items-center gap-1.5">
              <Switch id="budget-per-run" size="sm" checked={perRun} onCheckedChange={setPerRun} />
              <label htmlFor="budget-per-run">Each session on its own</label>
            </span>
            <span className="flex items-center gap-1.5">
              <Switch id="budget-stop" size="sm" checked={stop} onCheckedChange={setStop} />
              <label htmlFor="budget-stop">Stop work at the limit</label>
            </span>
            <div className="ml-auto flex gap-1">
              <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
                Cancel
              </Button>
              <Button size="sm" onClick={add} disabled={change.isPending}>
                Save
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
