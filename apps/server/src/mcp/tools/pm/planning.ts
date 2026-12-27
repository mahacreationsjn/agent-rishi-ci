import { StartPlanningRun } from "@agent-rishi/contracts";
import { z } from "zod";
import { reportToOf } from "../../../services/orchestration/passed-on";
import { defineTool, ToolError } from "../../define";
import { projectFor } from "../shared/helpers";
import { assertUserStarts } from "./issue-trust";

export const startPlanningRun = defineTool({
  name: "start_planning_run",
  description:
    "Start the project's Planning Team for an owner's request. Research, plan, review, and estimate run automatically. Only the owner can approve the plan and budget before the team files GitHub issues or saves an approved plan in a plain workspace.",
  roles: ["pm"],
  scope: "project",
  input: StartPlanningRun,
  handler: async (input, { services, projectId, sessionId, caller }) => {
    const project = projectFor(services, projectId);
    assertUserStarts(services, { caller, sessionId }, project, "start_planning_run");
    const reportTo = reportToOf(services, sessionId);
    const { id } = services.planning.create(projectId, {
      ...input,
      ...(sessionId ? { askedBy: { sessionId, ...(reportTo ? { reportTo } : {}) } } : {}),
    });
    const told = reportTo ? "The orchestrator is told" : "You are woken";
    return {
      runId: id,
      status: "started",
      note: `${told} when the plan waits for the user's approval, is in place, or the team stops: schedule no wake-up for it.`,
    };
  },
});

export const getPlanningRun = defineTool({
  name: "get_planning_run",
  description:
    "Read the status, review history and role reports of a Planning Team run in this project.",
  roles: ["pm"],
  scope: "project",
  input: z.object({ runId: z.string().min(1) }),
  handler: async ({ runId }, { services, projectId }) => {
    const run = services.planning.get(runId);
    if (run.projectId !== projectId) throw new ToolError("Planning run not found in this project");
    return run;
  },
});
