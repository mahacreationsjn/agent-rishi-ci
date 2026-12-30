import {
  type InboxItem,
  type NewEvent,
  type TeamRun,
  teamApprovalInboxId,
  teamSharedLine,
} from "@agent-rishi/contracts";
import type { InboxService } from "../inbox-service";
import { modelLine } from "./exact-model";
import { fieldText } from "./team-evidence";
import { contextLine } from "./team-input";
import { needsTeamPermissions, permissionDetails, permissionGate } from "./team-permissions";
import { teamRole } from "./team-state";

const MODEL_PREFIX = "team-model-wait:";

/** What people read first in a report, before its evidence. */
const FIRST_FIELDS = ["summary", "disagreements", "verdict", "plan"];
const MAX_REPORT = 12_000;

/**
 * The reports an owner gate lets through: each step's latest one, the newest first, so a plan is
 * there beside its review. What doesn't fit is named, never dropped in silence.
 */
function gateReports(run: TeamRun): string {
  const latest = new Map(run.reports.map((r) => [`${r.stepId}:${r.roleId}`, r]));
  const order = (key: string) => {
    const at = FIRST_FIELDS.indexOf(key);
    return at === -1 ? FIRST_FIELDS.length : at;
  };
  return [...latest.values()]
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
    .map((report) => {
      const role = run.roles.find(({ id }) => id === report.roleId)?.name ?? report.roleId;
      const text = Object.entries(report.fields)
        .sort(([a], [b]) => order(a) - order(b))
        .map(([key, value]) => fieldText(key, value))
        .join("\n");
      const cut =
        text.length > MAX_REPORT
          ? `${text.slice(0, MAX_REPORT)}…\n(Cut: ${text.length - MAX_REPORT} more characters. Read the whole report in the project's Planning tab before you decide.)`
          : text;
      const about = [
        report.model ? modelLine(report.model) : null,
        report.context ? contextLine(report.context) : null,
      ].flatMap((line) => (line ? [`${line}\n`] : []));
      return `\nReport of ${role} (${report.stepId}):\n${about.join("")}${cut}`;
    })
    .join("\n");
}

export function teamGateEvents(inbox: InboxService, run: TeamRun): NewEvent[] {
  const gate = inbox.find(teamApprovalInboxId(run.id));
  const budget = inbox.find(`team-budget:${run.id}`);
  const vault = inbox.find(`team-vault:${run.id}`);
  const events: NewEvent[] = [];
  const step = run.definition.steps[run.step];
  if (run.status === "awaiting_approval" && run.gateId && permissionGate(run)) {
    if (gate?.status !== "open" || gate.requestId !== run.gateId) {
      const item = {
        ...notice(
          teamApprovalInboxId(run.id),
          "team_approval",
          needsTeamPermissions(run.roles)
            ? "Approve team permissions"
            : "Approve the team's models",
          [run.definition.name, run.goal, permissionDetails(run)].join("\n\n"),
          run.projectId,
        ),
        requestId: run.gateId,
      };
      events.push(update(gate, item));
    }
  } else if (run.status === "awaiting_approval" && step?.kind === "owner_approval" && run.gateId) {
    if (gate?.status !== "open" || gate.requestId !== run.gateId) {
      const details = gateReports(run);
      const item = {
        ...notice(
          teamApprovalInboxId(run.id),
          "team_approval",
          step.title,
          [run.definition.name, run.goal, teamSharedLine(run), details].filter(Boolean).join("\n"),
          run.projectId,
        ),
        requestId: run.gateId,
      };
      events.push(update(gate, item));
    }
  } else if (gate?.status === "open") {
    events.push(inbox.closeEvent(gate, "resolved", null));
  }

  if (run.status === "waiting_budget" && run.reason?.startsWith("Declared ")) {
    const body = `${run.reason} Raise the limit from this run in the project's Planning tab.`;
    if (budget?.status !== "dismissed" && budget?.body !== body) {
      events.push(
        update(
          budget,
          notice(
            `team-budget:${run.id}`,
            "message",
            `${run.definition.name} reached its budget`,
            body,
            run.projectId,
          ),
        ),
      );
    }
  } else if (budget?.status === "open") {
    events.push(inbox.closeEvent(budget, "resolved", null));
  }
  if (run.status === "waiting_permission") {
    const role = step && teamRole(run, step);
    const body = [
      `${run.definition.name} is waiting for a Vault grant for role ${role?.id ?? ""}.`,
      run.reason === "team_integration_grant_needed"
        ? "In Settings › Vault, grant its declared GitHub issues token to this role and project."
        : "In Settings › Vault, grant its declared key to this role, project and model connection.",
      "The role resumes when the grant is ready.",
    ].join(" ");
    if (!vault || vault.status === "resolved" || (vault.status === "open" && vault.body !== body))
      events.push(
        update(
          vault,
          notice(
            `team-vault:${run.id}`,
            "message",
            "Team waiting for a Vault grant",
            body,
            run.projectId,
          ),
        ),
      );
  } else if (vault?.status === "open") {
    events.push(inbox.closeEvent(vault, "resolved", null));
  }
  return events;
}

export function syncTeamModelNotices(inbox: InboxService, runs: TeamRun[]): void {
  const groups = new Map<string, { role: string; count: number; reason: string }>();
  for (const run of runs) {
    if (run.status !== "waiting_model") continue;
    const step = run.definition.steps[run.step];
    const role = step && teamRole(run, step);
    if (!role) continue;
    const reason = run.reason ?? "no_eligible_model";
    const id = `${MODEL_PREFIX}${reason.slice(0, 150)}`;
    const group = groups.get(id);
    const names = new Set(group?.role.split(", ").filter(Boolean) ?? []);
    names.add(role.name);
    groups.set(id, { role: [...names].sort().join(", "), count: (group?.count ?? 0) + 1, reason });
  }
  const kinds = ["planning_model_wait"] as const;
  for (const item of [...inbox.list({ kinds }), ...inbox.list({ kinds, status: "dismissed" })]) {
    if (item.id.startsWith(MODEL_PREFIX) && !groups.has(item.id)) {
      const now = new Date().toISOString();
      inbox.put({ ...item, status: "resolved", updatedAt: now, resolvedAt: now });
    }
  }
  for (const [id, { role, count, reason }] of groups) {
    const before = inbox.find(id);
    if (before?.status === "dismissed") continue;
    const detail =
      reason === "runner_disconnected"
        ? "The runner is disconnected."
        : reason === "different_provider_required"
          ? "An eligible different provider is required."
          : reason.startsWith("exact_model_unavailable:")
            ? `It runs on one exact model only, which can't run now: ${reason.slice(reason.indexOf(":") + 1)}.`
            : "No eligible read-only model is available.";
    const body = `${count} queued. Roles: ${role}. ${detail} Work resumes when an eligible model is ready.`;
    if (before?.status !== "open" || before.body !== body) {
      inbox.put(notice(id, "planning_model_wait", "Teams waiting for a model", body, null));
    }
  }
}

function notice(
  id: string,
  kind: InboxItem["kind"],
  title: string,
  body: string,
  projectId: string | null,
): InboxItem {
  const now = new Date().toISOString();
  return {
    id,
    kind,
    status: "open",
    title,
    body,
    priority: "normal",
    notify: "needs_you",
    projectId,
    sessionId: null,
    threadId: null,
    itemId: null,
    requestId: null,
    issue: null,
    pr: null,
    automationRunId: null,
    createdAt: now,
    updatedAt: now,
    resolvedAt: null,
    resolution: null,
  };
}

function update(existing: InboxItem | undefined, item: InboxItem): NewEvent {
  return { type: existing ? "inbox.updated" : "inbox.created", sessionId: null, payload: { item } };
}
