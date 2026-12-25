import { z } from "zod";
import { renderProjectDigest } from "../../../services/orchestration/digest";
import { defineTool, ToolError } from "../../define";
import { statusOnce } from "../shared/unchanged";
import { userAskedThisTurn } from "./issue-trust";

/** `why_waiting`: single view of waiting runs, last completed step, blocker, and what clears it. */
export const whyWaiting = defineTool({
  name: "why_waiting",
  description:
    "Unified view of every waiting session, planning run, team run, and automation in this project: last completed step, current blocker, what event or person clears it, and grouped outage status.",
  roles: ["pm"],
  scope: "project",
  alwaysLoad: true,
  input: z.object({}),
  handler: async (_input, { services, projectId }) => services.waiting.snapshot(projectId),
});

/** `get_project_status` (§8.4, always loaded): the PM's digest on demand. */
export const getProjectStatus = defineTool({
  name: "get_project_status",
  description:
    "Current state of this project: running and queued work (work key, purpose, status, progress, age), next scheduled automation runs, open inbox items, recent finishes and failures. The same digest you get with every message, refreshed now. Not a way to wait: you get a message when work finishes.",
  roles: ["pm"],
  scope: "project",
  alwaysLoad: true,
  input: z.object({}),
  handler: async (_input, { services, projectId, sessionId }) => {
    const { orchestration } = services;
    const status = orchestration.projectStatus(projectId);
    return statusOnce(orchestration, sessionId, (now) =>
      renderProjectDigest(status, now, orchestration.timezone()),
    );
  },
});

/** `list_scheduled_runs` (§8.4, always loaded). */
export const listScheduledRuns = defineTool({
  name: "list_scheduled_runs",
  description: "Upcoming scheduled automation runs of this project, soonest first.",
  roles: ["pm"],
  scope: "project",
  alwaysLoad: true,
  input: z.object({ limit: z.int().min(1).max(50).optional() }),
  handler: async ({ limit }, { services, projectId }) => {
    const runs = services.orchestration.automation.listScheduledRuns(projectId, limit ?? 10);
    return { count: runs.length, runs };
  },
});

/** `skip_next_run` (§8.4, always loaded): e.g. a manual audit is still going. */
export const skipNextRun = defineTool({
  name: "skip_next_run",
  description:
    "Skip the next scheduled run of an automation in this project (for example because the same work started by hand will still be running).",
  roles: ["pm"],
  scope: "project",
  alwaysLoad: true,
  input: z.object({ automationId: z.string().min(1) }),
  handler: async ({ automationId }, { services, projectId }) => {
    const run = await services.orchestration.automation.skipNextRun(automationId, projectId);
    if (!run) throw new ToolError("That automation has no upcoming run");
    return { skipped: run };
  },
});

/** `pause_automation` (§8.4, always loaded). */
export const pauseAutomation = defineTool({
  name: "pause_automation",
  description: "Pause an automation in this project: no runs until resume_automation.",
  roles: ["pm"],
  scope: "project",
  alwaysLoad: true,
  input: z.object({ automationId: z.string().min(1) }),
  handler: async ({ automationId }, { services, projectId }) => {
    await services.orchestration.automation.pause(automationId, projectId, "pm");
    return "Automation paused.";
  },
});

/** `resume_automation` (§8.4, always loaded). */
export const resumeAutomation = defineTool({
  name: "resume_automation",
  description:
    "Resume an automation of this project that you paused. One the user paused, only in a turn the user's own message started.",
  roles: ["pm"],
  scope: "project",
  alwaysLoad: true,
  input: z.object({ automationId: z.string().min(1) }),
  handler: async ({ automationId }, { services, projectId, sessionId, caller }) => {
    const { automation } = services.orchestration;
    const asked = userAskedThisTurn(services, { caller, sessionId });
    if (!asked && !automation.pausedByPm(automationId, projectId)) {
      throw new ToolError(
        "Not resumed: you didn't pause this automation, and this turn wasn't started by the user's own message. The user resumes it in Automations.",
      );
    }
    await automation.resume(automationId, projectId, asked ? "user" : "pm");
    return "Automation resumed.";
  },
});

/** `cancel_queued_run` (§8.4, always loaded). */
export const cancelQueuedRun = defineTool({
  name: "cancel_queued_run",
  description: "Cancel an automation run of this project that is queued and has not started.",
  roles: ["pm"],
  scope: "project",
  alwaysLoad: true,
  input: z.object({ runId: z.string().min(1) }),
  handler: async ({ runId }, { services, projectId }) => {
    await services.orchestration.automation.cancelQueuedRun(runId, projectId);
    return "Queued run cancelled.";
  },
});
