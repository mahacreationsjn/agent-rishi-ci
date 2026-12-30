import {
  ResumeTeamRun,
  StartTeamRun,
  TeamBudgetRaise,
  TeamGateDecision,
} from "@agent-rishi/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { jsonBody } from "./validate";

export function teamRoutes({ teams }: AppServices) {
  return new Hono()
    .get("/runs/:runId", (c) => c.json(teams.get(c.req.param("runId"))))
    .post("/runs/:runId/decision", jsonBody(TeamGateDecision), (c) =>
      c.json(teams.decide(c.req.param("runId"), c.req.valid("json"))),
    )
    .post("/runs/:runId/resume", jsonBody(ResumeTeamRun), (c) =>
      c.json(teams.resume(c.req.param("runId"), c.req.valid("json").context)),
    )
    .post("/runs/:runId/budget", jsonBody(TeamBudgetRaise), (c) =>
      c.json(teams.raiseBudget(c.req.param("runId"), c.req.valid("json"))),
    );
}

export function projectTeamRoutes({ teams }: AppServices) {
  return new Hono()
    .get("/:id/teams", (c) => c.json(teams.catalog(c.req.param("id"))))
    .get("/:id/team-runs", (c) => c.json(teams.list(c.req.param("id"))))
    .post("/:id/teams/:teamId/runs", jsonBody(StartTeamRun), async (c) => {
      const { goal } = c.req.valid("json");
      return c.json(await teams.startRun(c.req.param("id"), c.req.param("teamId"), goal), 201);
    });
}
