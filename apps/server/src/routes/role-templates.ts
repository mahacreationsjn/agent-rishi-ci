import { RoleTemplateCatalogQuery } from "@agent-rishi/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { queryOf } from "./validate";

/** Read role definitions for the install and, when requested, one project. */
export function roleTemplateRoutes(services: AppServices) {
  return new Hono().get("/", queryOf(RoleTemplateCatalogQuery), (c) =>
    c.json(services.roleTemplates.list(c.req.valid("query").projectId)),
  );
}
