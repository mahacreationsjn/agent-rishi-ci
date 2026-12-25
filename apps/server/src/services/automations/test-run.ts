import {
  type Automation,
  type AutomationTestRunRequest,
  AutomationTestRunRequest as AutomationTestRunRequestSchema,
  type AutomationTestRunResponse,
  type GithubIssue,
  type Project,
} from "@agent-rishi/contracts";
import { findConflicts } from "../sessions/conflicts";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import { automationTimezone } from "./cron";
import { factoryOwnsIntake, type TriggerEvent, triggerMatches } from "./event-triggers";
import { overConcurrencyCap, overlapOutcome, preflightSkip } from "./guards";
import { baseVars, issueVars, prVars, renderTemplate, renderWorkKey } from "./prompt";
import type { RunStore } from "./runs";
import type { ScheduleStore } from "./schedule-store";

export interface TestRunDeps {
  runs: RunStore;
  repo: SessionRepo;
  sessions: SessionService;
  schedules: ScheduleStore;
  isEnabled: (automation: Automation, project: Project) => boolean;
  runAutonomy: (
    automation: Automation,
    project: Project,
    byPerson?: boolean,
  ) => ReturnType<typeof import("./approval").runAutonomy>;
  firesOnItsOwn: (project: Project) => boolean;
  now: () => Date;
}

/**
 * Dry-run simulation of an automation with a sample trigger. Uses the exact same routing,
 * guards, conflict, permission, and budget checks as real runs with zero side effects: no
 * persisted runs, no GitHub writes, no external messages, and no model calls.
 */
export function simulateAutomationRun(
  deps: TestRunDeps,
  automation: Automation,
  project: Project,
  raw: AutomationTestRunRequest,
): AutomationTestRunResponse {
  const req = AutomationTestRunRequestSchema.parse(raw);
  const now = req.now ? new Date(req.now) : deps.now();
  const triggeredBy =
    req.triggeredBy ??
    (automation.trigger.type === "event"
      ? "event"
      : automation.trigger.type === "cron"
        ? "cron"
        : "manual");
  const timezone = automationTimezone(automation, project);

  const sample = req.sample ?? {};
  const sampleEventName =
    sample.event ?? (automation.trigger.type === "event" ? automation.trigger.event : undefined);
  const sampleIssue: GithubIssue | undefined = sample.issueNumber
    ? {
        projectId: project.id,
        number: sample.issueNumber,
        title: sample.issueTitle ?? `Sample issue #${sample.issueNumber}`,
        body: "",
        state: "open",
        author: sample.issueAuthor ?? sample.author ?? "octocat",
        labels: sample.labels ?? [],
        comments: 0,
        sessionIds: [],
        url:
          project.kind === "github"
            ? `https://github.com/${project.github.owner}/${project.github.repo}/issues/${sample.issueNumber}`
            : `https://example.test/issues/${sample.issueNumber}`,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        closedAt: null,
      }
    : undefined;

  const vars = {
    ...baseVars(project, now, timezone),
    "hygiene.report": "(checked when the automation runs)",
    ...(sampleIssue ? issueVars(sampleIssue) : {}),
    ...(sample.prNumber
      ? prVars({
          id: `sample-pr-${sample.prNumber}`,
          projectId: project.id,
          number: sample.prNumber,
          title: sample.prTitle ?? `Sample PR #${sample.prNumber}`,
          state: "open",
          author: sample.author ?? "octocat",
          headBranch: sample.branch ?? "feat/sample",
          baseBranch: project.defaultBranch ?? "main",
          headSha: null,
          url:
            project.kind === "github"
              ? `https://github.com/${project.github.owner}/${project.github.repo}/pull/${sample.prNumber}`
              : `https://example.test/pull/${sample.prNumber}`,
          sessionId: null,
          checks: { state: "pending", total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
          reviewDecision: "none",
          reviews: [],
          mergeable: "unknown",
          linkedIssues: [],
          commits: [],
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
          mergedAt: null,
          closedAt: null,
        })
      : {}),
    ...(sample.context ?? {}),
  };

  const workKey = renderWorkKey(automation, vars);
  const role: "agent" | "pm" = automation.action.type === "start_session" ? "agent" : "pm";
  const autonomy = deps.runAutonomy(automation, project, req.byPerson);

  const issues: string[] = [];
  let triggerMatched = true;
  let skipReason: string | null = null;

  if (automation.action.type === "triage" && project.kind !== "github") {
    skipReason = "requires_github";
    issues.push("Triage automation requires a GitHub project.");
  }

  if (triggeredBy !== "manual") {
    if (!deps.isEnabled(automation, project)) {
      skipReason ??= "disabled";
      issues.push("Automation or project automations switch is disabled.");
    } else if (deps.schedules.get(automation.id, project.id)?.paused) {
      skipReason ??= "paused";
      issues.push("Automation is paused in this project.");
    } else if (!deps.firesOnItsOwn(project)) {
      skipReason ??= "manual_mode";
      issues.push(
        "Project is in manual autonomy mode; scheduled/event triggers do not fire automatically.",
      );
    }
  }

  if (automation.trigger.type === "event" && triggeredBy === "event") {
    const triggerEvent: TriggerEvent = {
      occurrenceSeq: 0,
      event: sampleEventName ?? automation.trigger.event,
      projectId: project.id,
      vars,
      issue: sampleIssue,
      labels: sample.labels ?? [],
      branches: sample.branch ? [sample.branch] : [],
      author: sample.author ?? sample.issueAuthor ?? null,
      outside: null,
      sessionId: null,
    };
    triggerMatched = triggerMatches(automation, triggerEvent);
    if (!triggerMatched) {
      skipReason ??= "filter_mismatch";
      issues.push("Sample trigger did not match the event filter.");
    } else if (factoryOwnsIntake(automation, triggerEvent.event, project)) {
      skipReason ??= "factory_intake";
      issues.push("Project is in a factory mode; the factory loop owns issue intake.");
    }
  }

  const pre = preflightSkip({
    guards: automation.guards,
    triggeredBy,
    now,
    timezone,
    runsToday: deps.runs.countToday(automation.id, project.id, now, timezone),
  });
  if (pre) {
    skipReason ??= pre;
    issues.push(`Preflight guard triggered: ${pre}.`);
  }

  const conflicts = findConflicts(
    { workKey, scope: { projectId: project.id } },
    deps.repo.activeWork(project.id),
  );
  const overlap = overlapOutcome(automation.guards, triggeredBy, conflicts);
  let willQueue = false;
  let hasConflict = false;
  if (overlap.kind === "conflict") {
    hasConflict = true;
    issues.push(
      `Would conflict with ${overlap.existing.length} active work item(s) on ${workKey}.`,
    );
  } else if (overlap.kind === "skip") {
    skipReason ??= overlap.reason;
    issues.push(`Overlap policy skipped run (${overlap.reason}).`);
  } else if (overlap.kind === "decide" && overlap.decision.resolution === "wait") {
    willQueue = true;
  }

  const active = deps.runs.activeCount(automation.id, project.id);
  if (overConcurrencyCap(automation.guards, triggeredBy, active, willQueue)) {
    skipReason ??= "concurrency";
    issues.push(`Concurrency cap reached (${active}/${automation.guards.maxConcurrent}).`);
  }

  const sim = deps.sessions.simulateStartTarget({
    projectId: project.id,
    role,
    provider: automation.action.type === "start_session" ? automation.action.provider : undefined,
    model: automation.action.type === "start_session" ? automation.action.model : undefined,
    autonomy: autonomy ?? undefined,
  });
  issues.push(...sim.warnings);

  const permissionWarnings: string[] = [...sim.warnings];
  if (
    automation.action.type === "start_session" &&
    automation.action.autonomy &&
    autonomy &&
    automation.action.autonomy !== autonomy
  ) {
    const msg = `Requested autonomy "${automation.action.autonomy}" is capped at "${autonomy}" until owner approval.`;
    permissionWarnings.push(msg);
    issues.push(msg);
  }
  if (!sim.toolKindsEnforced) {
    issues.push(`Selected provider ${sim.model.provider} cannot enforce declared tool-kind rules.`);
  }

  const promptPreview =
    automation.action.type === "start_session"
      ? renderTemplate(automation.action.prompt, vars)
      : automation.action.type === "message_pm"
        ? renderTemplate(automation.action.message, vars)
        : `Triage issue #${sample.issueNumber ?? "<n>"}: ${sample.issueTitle ?? "(sample)"}`;

  const title =
    automation.action.type === "start_session" && automation.action.title
      ? renderTemplate(automation.action.title, vars)
      : automation.name;

  let outcome: AutomationTestRunResponse["outcome"] = "would_run";
  if (!sim.model.allowedByPolicy || !sim.toolKindsEnforced || skipReason === "requires_github") {
    outcome = "would_fail_policy";
  } else if (skipReason) {
    outcome = "would_skip";
  } else if (hasConflict) {
    outcome = "would_conflict";
  } else if (sim.holds.length > 0) {
    outcome = "would_hold";
  } else if (willQueue || !sim.model.available) {
    outcome = "would_queue";
  }

  return {
    automationId: automation.id,
    projectId: project.id,
    triggeredBy,
    outcome,
    triggerMatched,
    skipReason,
    role,
    connection: sim.connection,
    model: sim.model,
    permissions: {
      autonomy: autonomy ?? null,
      approvedAutonomy: automation.approvedAutonomy ?? null,
      toolKindRulesCount: sim.toolKindRulesCount,
      toolKindsEnforced: sim.toolKindsEnforced,
      warnings: permissionWarnings,
    },
    budget: {
      held: sim.holds.length > 0,
      holds: sim.holds,
    },
    rendered: {
      workKey,
      title,
      promptPreview: promptPreview.slice(0, 1_500),
    },
    issues: [...new Set(issues)],
    sideEffects: {
      githubWrites: 0,
      externalMessages: 0,
      modelCalls: 0,
      persistedRuns: 0,
    },
  };
}
