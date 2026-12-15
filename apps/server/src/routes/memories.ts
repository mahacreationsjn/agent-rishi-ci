import {
  type AgentMemory,
  EditMemoryRequest,
  type MemoryEntry,
  MemoryListQuery,
  OWNER_MEMORY_SCOPE,
  RememberRequest,
} from "@agent-rishi/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { copiedFrom } from "../services/memory/sources";
import { isLearned, isWaiting } from "../services/memory/work-memory";
import { jsonBody, queryOf } from "./validate";

/** The user's own view of the memory (§8.5): Settings › Memory, and a project's Settings. */
export function memoryRoutes(services: AppServices) {
  const { memory } = services.orchestration;
  const shown = (m: AgentMemory): MemoryEntry => {
    const projectId = m.projectId === OWNER_MEMORY_SCOPE ? null : m.projectId;
    return {
      id: m.id,
      text: m.content,
      projectId,
      projectName: projectId && services.projects.get(projectId).name,
      from: copiedFrom(m.id) ?? (isLearned(m) ? "agent" : "user"),
      waiting: isWaiting(m),
      keptOut: m.verificationStatus === "invalidated",
      createdAt: m.createdAt,
    };
  };
  return (
    new Hono()
      .get("/", queryOf(MemoryListQuery), (c) => {
        const { projectId } = c.req.valid("query");
        return c.json(memory.list(projectId && services.projects.get(projectId).id).map(shown));
      })
      .post("/", jsonBody(RememberRequest), (c) => {
        const { text, projectId } = c.req.valid("json");
        const scope = projectId ? services.projects.get(projectId).id : OWNER_MEMORY_SCOPE;
        return c.json(shown(memory.remember(scope, text)), 201);
      })
      .patch("/:id", jsonBody(EditMemoryRequest), (c) =>
        c.json(shown(memory.edit(c.req.param("id"), c.req.valid("json").text))),
      )
      // A note or a lesson is kept out of the memory; its source still has it.
      .delete("/:id", (c) => {
        memory.forget(c.req.param("id"));
        return c.body(null, 204);
      })
      .post("/:id/approve", (c) => c.json(shown(memory.approve(c.req.param("id")))))
      .post("/:id/restore", (c) => c.json(shown(memory.restore(c.req.param("id")))))
  );
}
