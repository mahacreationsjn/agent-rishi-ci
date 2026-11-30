import {
  BudgetAllowRequest,
  BudgetCreate,
  BudgetLimitRequest,
  BudgetPatchRequest,
  BudgetRemoveQuery,
  UsageQuery,
  UsageSettingsUpdate,
} from "@agent-rishi/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { jsonBody, queryOf } from "./validate";

/**
 * `/api/usage` (§12.6): report for a range, CSV export, per-session and per-project spend,
 * rate-limit windows, budgets and the editable price table.
 */
export function usageRoutes(s: AppServices) {
  return (
    new Hono()
      .get("/report", queryOf(UsageQuery), async (c) =>
        c.json(await s.usage.report(c.req.valid("query"))),
      )
      .get("/export.csv", queryOf(UsageQuery), (c) => {
        const q = c.req.valid("query");
        return c.body(s.usage.csv(q), 200, {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="agent-rishi-usage-${q.from}-to-${q.to}.csv"`,
        });
      })
      .get("/sessions/:id", async (c) => c.json(await s.usage.sessionUsage(c.req.param("id"))))
      .get("/projects/:id", async (c) => c.json(await s.usage.projectSpend(c.req.param("id"))))
      .get("/limits", async (c) => c.json(await s.usage.limits()))
      .get("/budgets", (c) => c.json(s.usage.budgets()))
      .get("/settings", (c) => c.json(s.usage.settingsResponse()))
      // The owner's settings as read at their revision; 409 settings_changed if changed since.
      .put("/settings", jsonBody(UsageSettingsUpdate), (c) =>
        c.json(s.usage.updateSettings(c.req.valid("json"))),
      )
      // One budget at a time, on what is stored and the revision it was read at (§8, F10b).
      .post("/budgets", jsonBody(BudgetCreate), (c) =>
        c.json(s.usage.addBudget(c.req.valid("json"))),
      )
      .patch("/budgets/:id", jsonBody(BudgetPatchRequest), (c) =>
        c.json(s.usage.updateBudget(c.req.param("id"), c.req.valid("json"))),
      )
      .delete("/budgets/:id", queryOf(BudgetRemoveQuery), (c) =>
        c.json(s.usage.removeBudget(c.req.param("id"), c.req.valid("query").revision)),
      )
      .post("/budgets/:id/limit", jsonBody(BudgetLimitRequest), (c) => {
        const { limitUsd, revision } = c.req.valid("json");
        return c.json(s.usage.raiseBudget(c.req.param("id"), limitUsd, revision));
      })
      .post("/budgets/:id/allow", jsonBody(BudgetAllowRequest), (c) => {
        const { sessionId, revision } = c.req.valid("json");
        return c.json(s.usage.allowBudget(c.req.param("id"), sessionId ?? null, revision));
      })
  );
}
