import {
  type InboxItem,
  type NewEvent,
  type TeamRun,
  teamApprovalInboxId,
} from "@agent-rishi/contracts";
import type { InboxService } from "../inbox-service";
import { teamRole } from "./team-state";

const MODEL_PREFIX = "team-model-wait:";

export function teamGateEvents(inbox: InboxService, run: TeamRun): NewEvent[] {
  const gate = inbox.find(teamApprovalInboxId(run.id));
  const budget = inbox.find(`team-budget:${run.id}`);
  const events: NewEvent[] = [];
  const step = run.definition.steps[run.step];
  if (run.status === "awaiting_approval" && step?.kind === "owner_approval" && run.gateId) {
    if (gate?.status !== "open" || gate.requestId !== run.gateId) {
      const last = run.reports.at(-1);
      const details = last
        ? Object.entries(last.fields)
            .map(([key, value]) => `${key}: ${value}`)
            .join("\n")
            .slice(0, 4_000)
        : "";
      const item = {
        ...notice(
          teamApprovalInboxId(run.id),
          "team_approval",
          step.title,
          [run.definition.name, run.goal, details].filter(Boolean).join("\n"),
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
    const id = `${MODEL_PREFIX}${reason}`;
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
