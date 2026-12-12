import {
  CreateExecutionTargetRequest,
  type ExecutionBackendsResponse,
  type ExecutionTargetResponse,
  type ExecutionTargetsResponse,
  type ExecutionTargetTestResponse,
  UpdateExecutionTargetRequest,
} from "@agent-rishi/contracts";
import { Hono } from "hono";
import { z } from "zod";
import type { AppServices } from "../services/container";
import { jsonBody, queryOf } from "./validate";

/**
 * `/api/execution`: where agent sessions can run (`docs/remote-runners.md` §5) and the
 * execution target registry (`/api/execution/targets`, `docs/unified-server-workspace.md`).
 */
export function executionRoutes(s: AppServices) {
  return new Hono()
    .get(
      "/backends",
      queryOf(
        z.object({ projectId: z.string().min(1).optional(), refresh: z.enum(["true"]).optional() }),
      ),
      async (c) => {
        const { projectId, refresh } = c.req.valid("query");
        const project = projectId ? s.projects.get(projectId) : undefined;
        const backends = await s.sandboxes.statuses(project, { refresh: refresh === "true" });
        return c.json<ExecutionBackendsResponse>({ backends });
      },
    )
    .get("/targets", (c) => {
      return c.json<ExecutionTargetsResponse>({ targets: s.executionTargets.list() });
    })
    .get("/targets/:id", (c) => {
      return c.json<ExecutionTargetResponse>({ target: s.executionTargets.get(c.req.param("id")) });
    })
    .post("/targets", jsonBody(CreateExecutionTargetRequest), (c) => {
      const target = s.executionTargets.create(c.req.valid("json"));
      return c.json<ExecutionTargetResponse>({ target }, 201);
    })
    .patch("/targets/:id", jsonBody(UpdateExecutionTargetRequest), (c) => {
      const target = s.executionTargets.update(c.req.param("id"), c.req.valid("json"));
      return c.json<ExecutionTargetResponse>({ target });
    })
    .delete("/targets/:id", (c) => {
      s.executionTargets.remove(c.req.param("id"));
      return c.json({ ok: true });
    })
    .post("/targets/:id/test", async (c) => {
      return c.json<ExecutionTargetTestResponse>(await s.executionTargets.test(c.req.param("id")));
    });
}
