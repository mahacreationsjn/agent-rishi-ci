import { VideoJobRef } from "@agent-rishi/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { badRequest } from "../services/errors";

export function videoRoutes(services: AppServices) {
  return new Hono()
    .get("/connections", async (c) => c.json(await services.video.connections()))
    .get("/jobs", (c) => c.json(services.video.list()))
    .post("/jobs/:jobId/cancel", (c) => {
      const parsed = VideoJobRef.safeParse({ jobId: c.req.param("jobId") });
      if (!parsed.success) throw badRequest("Invalid video job ID.");
      return c.json(services.video.cancelAsOwner(parsed.data.jobId));
    });
}
