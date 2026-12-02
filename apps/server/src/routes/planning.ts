import {
  BUILT_IN_PLANNING_TEAM,
  PlanningApprovalDecision,
  ResumePlanningRun,
  StartPlanningRun,
} from "@agent-rishi/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { jsonBody } from "./validate";

export function planningRoutes({ planning }: AppServices) {
  return new Hono()
    .get("/planning", (c) => c.json(BUILT_IN_PLANNING_TEAM))
    .get("/planning/runs/:runId", (c) => c.json(planning.get(c.req.param("runId"))))
    .post("/planning/runs/:runId/approval", jsonBody(PlanningApprovalDecision), (c) =>
      c.json(planning.approve(c.req.param("runId"), c.req.valid("json"))),
    )
    .post("/planning/runs/:runId/resume", jsonBody(ResumePlanningRun), (c) =>
      c.json(planning.resume(c.req.param("runId"), c.req.valid("json"))),
    );
}

export function projectPlanningRoutes({ planning }: AppServices) {
  return new Hono()
    .get("/:id/teams/planning/runs", (c) => c.json(planning.list(c.req.param("id"))))
    .post("/:id/teams/planning/runs", jsonBody(StartPlanningRun), (c) =>
      c.json(planning.create(c.req.param("id"), c.req.valid("json")), 201),
    );
}
