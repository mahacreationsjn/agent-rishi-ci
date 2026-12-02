import {
  type ResumeTeamRun,
  type StartTeamRun,
  type TeamBudgetRaise,
  TeamCatalogResponse,
  type TeamGateDecision,
  TeamRun,
} from "@agent-rishi/contracts";
import { z } from "zod";
import type { Fetcher } from "./http";

export interface TeamsApi {
  catalog(projectId: string): Promise<TeamCatalogResponse>;
  list(projectId: string): Promise<TeamRun[]>;
  start(projectId: string, teamId: string, input: z.infer<typeof StartTeamRun>): Promise<TeamRun>;
  decide(runId: string, decision: TeamGateDecision): Promise<TeamRun>;
  resume(runId: string, input: z.infer<typeof ResumeTeamRun>): Promise<TeamRun>;
  raise(runId: string, change: TeamBudgetRaise): Promise<TeamRun>;
}

export function httpTeamsApi(http: Fetcher): TeamsApi {
  const project = (id: string) => `/projects/${encodeURIComponent(id)}`;
  const run = (id: string) => `/teams/runs/${encodeURIComponent(id)}`;
  const parse = (value: unknown) => TeamRun.parse(value);
  return {
    catalog: (id) => http.get(`${project(id)}/teams`, (value) => TeamCatalogResponse.parse(value)),
    list: (id) => http.get(`${project(id)}/team-runs`, (value) => z.array(TeamRun).parse(value)),
    start: (id, team, input) =>
      http.post(`${project(id)}/teams/${encodeURIComponent(team)}/runs`, input, parse),
    decide: (id, decision) => http.post(`${run(id)}/decision`, decision, parse),
    resume: (id, input) => http.post(`${run(id)}/resume`, input, parse),
    raise: (id, change) => http.post(`${run(id)}/budget`, change, parse),
  };
}
