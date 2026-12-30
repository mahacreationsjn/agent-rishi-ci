import type { PlanningRun, TeamRun } from "@agent-rishi/contracts";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { projects } from "./schema-core";

export const teamRuns = sqliteTable(
  "team_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    status: text("status").$type<TeamRun["status"]>().notNull(),
    updatedAt: text("updated_at").notNull(),
    run: text("run", { mode: "json" }).$type<TeamRun>().notNull(),
  },
  (t) => [
    index("team_runs_project").on(t.projectId, t.updatedAt),
    index("team_runs_status").on(t.status, t.updatedAt),
  ],
);

/** The text of a run's background files. The run names them with their hashes. */
export const teamBackground = sqliteTable(
  "team_background",
  {
    runId: text("run_id").notNull(),
    position: integer("position").notNull(),
    path: text("path").notNull(),
    text: text("text").notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.position] })],
);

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
