import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { AgentConfigService } from "../src/services/agent-config/agent-config-service";
import { runTool } from "../src/services/exec";
import { FACTORY_STARTER } from "../src/services/factory/starter";
import { ProjectService } from "../src/services/projects/project-service";
import type { LauncherDeps } from "../src/services/sessions/launch-options";
import { SessionLauncher } from "../src/services/sessions/launcher";
import type { SessionRepo } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

/** Nobody watches the factory's agents or a team's, so the user's own connectors aren't theirs. */
describe("which sessions get only their own tools", () => {
  let dir: string;
  let database: Database;
  let store: EventStore;
  let projects: ProjectService;
  let projectId: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "agent-rishi-own-tools-"));
    database = openDatabase(join(dir, "agent-rishi.db"));
    store = new EventStore(database.db);
    projects = new ProjectService({
      db: database.db,
      store,
      exec: runTool,
      projectsDir: join(dir, "clones"),
    });
    const path = join(dir, "work", "app");
    mkdirSync(path, { recursive: true });
    projectId = (await projects.create({ source: { type: "local", path } })).project.id;
  });
  afterEach(async () => {
    database.close();
    await removeTree(dir);
  });

  const ownToolsOnly = (session: Partial<Session>) =>
    new SessionLauncher({
      runner: { mcpProxyUrl: () => null },
      projects,
      home: join(dir, "home"),
    } as unknown as LauncherDeps).sessionOptions({ ...sampleSession, projectId, ...session })
      .ownToolsOnly;

  /** What switching the project to a dark factory stores. */
  const goDark = () =>
    store.append([
      {
        type: "project.updated",
        sessionId: null,
        payload: { project: { ...projects.get(projectId), autonomyMode: "dark_factory" } },
      },
    ]);

  it("is every agent the factory started, whatever the mode", () => {
    expect(ownToolsOnly({ startedBy: FACTORY_STARTER })).toBe(true);
    goDark();
    expect(ownToolsOnly({ startedBy: FACTORY_STARTER })).toBe(true);
  });

  it("is the project manager of a dark factory", () => {
    const pm = { role: "pm", startedBy: { kind: "user" } } as const;
    expect(ownToolsOnly(pm)).toBeUndefined();
    goDark();
    expect(ownToolsOnly(pm)).toBe(true);
  });

  it("is every role of a team, the Planning Team's too, whoever started the run", () => {
    const team = { runId: "r", roleId: "researcher" };
    for (const teamId of ["research-council", "planning"]) {
      for (const startedBy of [{ kind: "pm" }, { kind: "user" }] as const) {
        expect(ownToolsOnly({ team: { ...team, teamId }, startedBy }), teamId).toBe(true);
      }
    }
  });

  it("lists no server of the user's as loaded in their sessions", () => {
    const home = join(dir, "user");
    mkdirSync(home, { recursive: true });
    const server = { type: "http", url: "https://mail.example/mcp" };
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { mail: server } }));
    let startedBy: Session["startedBy"] = { kind: "user" };
    let team: Session["team"];
    const service = new AgentConfigService({
      home,
      projects,
      repo: {
        get: () => ({ ...sampleSession, provider: "claude", projectId, startedBy, team }),
      } as unknown as SessionRepo,
      backupDir: join(dir, "backups"),
      disabledHooksFile: join(dir, "disabled-hooks.json"),
      mcpProxyUrl: () => null,
      runner: { request: () => Promise.reject(new Error("no runner")) },
      reportedCommands: () => null,
    });
    const names = () => service.loaded("s1").mcpServers.map((s) => s.name);
    expect(names()).toEqual(["mail"]);
    startedBy = FACTORY_STARTER;
    expect(names()).toEqual([]);
    startedBy = { kind: "pm" };
    expect(names()).toEqual(["mail"]);
    team = { teamId: "research-council", runId: "r", roleId: "researcher" };
    expect(names()).toEqual([]);
  });

  it("is no session the user started", () => {
    goDark();
    expect(ownToolsOnly({ startedBy: { kind: "user" } })).toBeUndefined();
    expect(ownToolsOnly({ projectId: null, startedBy: { kind: "user" } })).toBeUndefined();
  });
});
