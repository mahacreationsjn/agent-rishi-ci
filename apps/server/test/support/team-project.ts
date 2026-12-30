import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Connection,
  type ModelInfo,
  Project,
  type RouteChoice,
  type TeamRun,
  type TeamSession,
} from "@agent-rishi/contracts";
import { stringify } from "yaml";
import { startServer } from "../../src";
import { runTool } from "../../src/services/exec";
import type { TeamModelObservation } from "../../src/services/teams/planning-models";
import { declaredTeamHolds } from "../../src/services/teams/team-budgets";
import { TeamCatalog } from "../../src/services/teams/team-catalog";
import { TeamService } from "../../src/services/teams/team-service";
import { TeamStarts } from "../../src/services/teams/team-start";
import { removeTree } from "./remove-tree";

export interface RoleStart {
  sessionId: string;
  team: TeamSession;
  prompt: string;
  provider: string;
  model: string | null;
  commit?: string;
}

/** A role's session as its test plays it: what it answers, by which start of the run it is. */
export type Answer = (start: RoleStart, number: number) => TeamModelObservation;

export const finished = (provider: string, report: unknown): TeamModelObservation => ({
  state: "finished",
  provider,
  report,
});

/** A project with team files, and the real team service on it with scripted model sessions. */
export async function teamProject(
  over: Partial<Project> = {},
  connections: () => readonly Connection[] = () => [],
) {
  const root = mkdtempSync(join(tmpdir(), "agent-rishi-team-project-"));
  const home = join(root, "home");
  const repo = join(root, "repo");
  const files = join(repo, ".agent-rishi", "teams");
  mkdirSync(files, { recursive: true });
  const server = await startServer({
    port: 0,
    dataDir: home,
    token: "e".repeat(64),
    runner: false,
    secrets: "memory",
    checkSetupOnStart: false,
  });
  const { db, store, projects, inbox, roleTemplates, usage } = server.services;
  await server.services.teams.stop();
  const now = new Date().toISOString();
  const project = Project.parse({
    id: "p",
    name: "Example",
    slug: "example",
    path: repo,
    kind: "local",
    defaultBranch: null,
    defaultProvider: null,
    autonomy: null,
    timezone: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  });
  store.append([{ type: "project.created", sessionId: null, payload: { project } }]);

  const catalog = new TeamCatalog(home, projects, roleTemplates, connections);
  /** Values the Vault holds. */
  const vaultValues: string[] = [];
  const starts = new TeamStarts({
    db,
    home,
    exec: runTool,
    vault: { knownValues: () => vaultValues },
  });
  let service: TeamService | undefined;
  /** Every state the run was saved in, in order. */
  const saved: TeamRun[] = [];
  store.subscribe((events) => {
    for (const { type, payload } of events)
      if (type === "team_run.updated") saved.push((payload as { run: TeamRun }).run);
  });

  return {
    server,
    /** The owner's list of models for agents. */
    agentModels: [] as RouteChoice[],
    /** The context window of every model; null: nobody knows. */
    window: null as number | null,
    catalog,
    projectId: project.id,
    project,
    repo,
    vaultValues,
    starts,
    git: (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
        {
          encoding: "utf8",
          stdio: "pipe",
        },
      ).trim(),
    saved,
    write: (name: string, value: unknown) =>
      writeFileSync(join(files, `${name}.yaml`), stringify(value)),
    /**
     * `providers`: what each offers, in the order the router would choose them. `refused`: a
     * start that throws, before its session was made or after.
     */
    run(
      answer: Answer,
      providers: Record<string, ModelInfo[]> = { codex: [] },
      refused: (number: number) => "before" | "after" | undefined = () => undefined,
    ) {
      const started: RoleStart[] = [];
      const answers = new Map<string, () => TeamModelObservation>();
      service = new TeamService({
        db,
        store,
        projects,
        inbox,
        catalog,
        starts,
        models: {
          chooseRole: (_project, { excluded }) => {
            const provider = Object.keys(providers).find((id) => !excluded.includes(id));
            return provider
              ? { target: { provider, model: null, connectionId: null } }
              : { status: "waiting_model", reason: "different_provider_required" };
          },
          startRole: async (request, { provider, model }) => {
            const start = { ...request, provider, model };
            const number = started.push(start);
            const when = refused(number);
            if (when !== "before") answers.set(request.sessionId, () => answer(start, number));
            if (when) throw new Error("The start failed");
          },
          observe: (id) => answers.get(id)?.() ?? { state: "missing" },
          retire: async () => {},
          window: () => this.window,
        },
        availableModels: (provider) => providers[provider] ?? [],
        release: () => {},
        agentModels: () => this.agentModels,
        limits: (team) => declaredTeamHolds(db, team, { prices: [], today: usage.today() }),
      });
      service.start();
      return { service, starts: started };
    },
    async close() {
      await service?.stop();
      await server.close();
      await removeTree(root);
    },
  };
}
