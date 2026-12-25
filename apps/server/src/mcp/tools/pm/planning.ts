import { StartPlanningRun } from "@agent-rishi/contracts";
import { z } from "zod";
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
    const { id, status } = services.planning.create(projectId, input);
    return { runId: id, status };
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
