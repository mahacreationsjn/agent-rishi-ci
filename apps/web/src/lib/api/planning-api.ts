import {
  type PlanningApprovalDecision,
  PlanningRun,
  type ResumePlanningRun,
  type StartPlanningRun,
} from "@agent-rishi/contracts";
import { z } from "zod";
import type { Fetcher } from "./http";

export interface PlanningApi {
  list(projectId: string): Promise<PlanningRun[]>;
  get(runId: string): Promise<PlanningRun>;
  start(projectId: string, input: z.infer<typeof StartPlanningRun>): Promise<PlanningRun>;
  approve(runId: string, decision: PlanningApprovalDecision): Promise<PlanningRun>;
  resume(runId: string, input: z.infer<typeof ResumePlanningRun>): Promise<PlanningRun>;
}

export function httpPlanningApi(http: Fetcher): PlanningApi {
  const runs = (projectId: string) =>
    `/projects/${encodeURIComponent(projectId)}/teams/planning/runs`;
  const run = (runId: string) => `/teams/planning/runs/${encodeURIComponent(runId)}`;
  return {
    list: (projectId) => http.get(runs(projectId), (value) => z.array(PlanningRun).parse(value)),
    get: (id) => http.get(run(id), (value) => PlanningRun.parse(value)),
    start: (id, input) => http.post(runs(id), input, (value) => PlanningRun.parse(value)),
    approve: (id, decision) =>
      http.post(`${run(id)}/approval`, decision, (value) => PlanningRun.parse(value)),
    resume: (id, input) =>
      http.post(`${run(id)}/resume`, input, (value) => PlanningRun.parse(value)),
  };
}
