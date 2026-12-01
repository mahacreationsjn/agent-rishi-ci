import type { PlanningRun } from "@agent-rishi/contracts";
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { projects } from "./schema-core";

export const planningRuns = sqliteTable(
  "planning_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    status: text("status").$type<PlanningRun["status"]>().notNull(),
    updatedAt: text("updated_at").notNull(),
    run: text("run", { mode: "json" }).$type<PlanningRun>().notNull(),
  },
  (t) => [
    index("planning_runs_project").on(t.projectId, t.updatedAt),
    index("planning_runs_status").on(t.status, t.updatedAt),
  ],
);
