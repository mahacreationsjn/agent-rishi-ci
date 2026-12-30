import { StartTeamRun, teamSharedLine } from "@agent-rishi/contracts";
import { z } from "zod";
import { defineTool, ToolError } from "../../define";
import { projectFor } from "../shared/helpers";
import { assertUserStarts } from "./issue-trust";

export const listProjectTeams = defineTool({
  name: "list_project_teams",
  description:
    "List this project's YAML teams and whether they can run, with recent runs and their status.",
  roles: ["pm"],
  scope: "project",
  input: z.object({}),
  handler: async (_input, { services, projectId }) => ({
    ...services.teams.catalog(projectId),
    runs: services.teams.summary(projectId),
  }),
});

export const startTeamRun = defineTool({
  name: "start_team_run",
  description:
    "Start a file-defined team in this project for an owner's request. Inbox approval gates can only be answered by the owner.",
  roles: ["pm"],
  scope: "project",
  input: StartTeamRun.extend({ teamId: z.string().min(1) }),
  handler: async (input, { services, projectId, sessionId, caller }) => {
    const project = projectFor(services, projectId);
    assertUserStarts(services, { caller, sessionId }, project, "start_team_run");
    const run = await services.teams.startRun(projectId, input.teamId, input.goal);
    const shared = teamSharedLine(run);
    return { runId: run.id, status: run.status, ...(shared ? { shared } : {}) };
  },
});

export const getTeamRun = defineTool({
  name: "get_team_run",
  description: "Read the progress and structured role reports for a YAML team run in this project.",
  roles: ["pm"],
  scope: "project",
  input: z.object({ runId: z.string().min(1) }),
  handler: async ({ runId }, { services, projectId }) => {
    const run = services.teams.get(runId);
    if (run.projectId !== projectId) throw new ToolError("Team run not found in this project");
    return run;
  },
});
