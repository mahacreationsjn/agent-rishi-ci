import { AutomationTestRunRequest, ConflictDecision, TriageReport } from "@agent-rishi/contracts";
import { z } from "zod";
import { defineTool, ToolError } from "../../define";
import { inGithubProject } from "../github/available";
import { githubProject, projectFor } from "../shared/helpers";
import { userAskedThisTurn } from "./issue-trust";

/** `list_automations` (§8.3): this project's automations with their state. */
export const listAutomations = defineTool({
  name: "list_automations",
  description:
    "This project's automations (security audit, dependency updates, triage, ...): trigger, action, guards, whether each is enabled or paused here, its next scheduled run and its latest run.",
  roles: ["pm"],
  scope: "project",
  input: z.object({}),
  handler: async (_input, { services, projectId }) => {
    const { automations } = services.automations.list(projectId);
    return {
      count: automations.length,
      automations: automations.map((item) => ({
        id: item.automation.id,
        name: item.automation.name,
        trigger: item.automation.trigger,
        action: item.automation.action.type,
        workKey: item.automation.workKey ?? null,
        overlapPolicy: item.automation.guards.overlapPolicy,
        state: item.states.find((st) => st.projectId === projectId) ?? null,
        lastRun: item.lastRun
          ? {
              id: item.lastRun.id,
              status: item.lastRun.status,
              skipReason: item.lastRun.skipReason,
              sessionId: item.lastRun.sessionId,
              startedAt: item.lastRun.startedAt,
            }
          : null,
      })),
    };
  },
});

/** `run_automation` (§8.3, §8.4): run now, with the conflict check. */
export const runAutomation = defineTool({
  name: "run_automation",
  description:
    "Run one of this project's automations now (also a paused one). One that is off runs only in a turn the user's own message started. If matching work is already running or queued, nothing starts and the result is 'conflict' with the existing work: choose the resolution yourself and call again with conflict = {resolution: 'wait'}, {resolution: 'skip'}, {resolution: 'join', sessionId} or {resolution: 'force', reason}.",
  roles: ["pm"],
  scope: "project",
  input: z.object({
    automationId: z.string().min(1),
    conflict: ConflictDecision.optional(),
  }),
  handler: async ({ automationId, conflict }, { services, projectId, sessionId, caller }) => {
    // Off, nobody approved what it does now: it may be one a stranger's text had you write.
    if (
      projectFor(services, projectId).kind === "github" &&
      !services.automations.isOn(automationId, projectId) &&
      !userAskedThisTurn(services, { caller, sessionId })
    ) {
      throw new ToolError(
        "Not run: this automation is off, so the user hasn't approved what it does now, and this turn wasn't started by the user's own message. The user can run it or switch it on in Automations.",
      );
    }
    return services.automations.run(automationId, { projectId, conflict });
  },
});

/** `test_automation`: simulate an automation with a sample trigger without side effects. */
export const testAutomation = defineTool({
  name: "test_automation",
  description:
    "Simulate an automation with a sample trigger using real routing, policy, permissions, and budget checks without GitHub writes, external messages, model calls, or persisted runs.",
  roles: ["pm"],
  scope: "project",
  input: AutomationTestRunRequest.omit({ projectId: true }).extend({
    automationId: z.string().min(1),
  }),
  handler: async ({ automationId, ...req }, { services, projectId }) =>
    services.automations.testRun(automationId, { ...req, projectId }),
});

/** `report_triage` (§10 issue triage): what the PM decided, so Agent Rishi can act on it. */
export const reportTriage = defineTool({
  name: "report_triage",
  description:
    "After classifying a new issue and applying labels/comment with triage_issue, report the decision. For 'ready' issues Agent Rishi then either starts an agent session (when the project's triage policy allows it) or asks the user 'Should I take this on?' in the inbox. Do not call start_session for triaged issues yourself.",
  roles: ["pm"],
  scope: "project",
  isAvailable: inGithubProject,
  input: TriageReport,
  handler: async (report, { services, projectId }) =>
    services.automations.triage.report(githubProject(services, projectId), report),
});
