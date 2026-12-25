import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { executionTargets } from "../src/db/schema-execution";
import { EventStore } from "../src/events/store";
import { updateProject } from "../src/mcp/tools/orchestrator/projects";
import { runTool } from "../src/services/exec";
import { agentSandbox } from "../src/services/projects/agent-sandbox";
import { ProjectService } from "../src/services/projects/project-service";
import type { RunnerPort } from "../src/services/runner-port";
import type { LauncherDeps } from "../src/services/sessions/launch-options";
import { SessionLauncher } from "../src/services/sessions/launcher";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

// A project can run its agents in the OS sandbox (§11.2): off by default, and never silently off.
let dir: string;
let database: Database;
let problem: string | null;
let projects: ProjectService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-agent-sandbox-"));
  database = openDatabase(join(dir, "agent-rishi.db"));
  problem = null;
  projects = new ProjectService({
    db: database.db,
    store: new EventStore(database.db),
    exec: runTool,
    projectsDir: join(dir, "clones"),
    sandboxProblem: () => problem,
  });
});
afterEach(async () => {
  database.close();
  await removeTree(dir);
});

async function addProject(name: string): Promise<string> {
  const path = join(dir, "work", name);
  mkdirSync(path, { recursive: true });
  return (await projects.create({ source: { type: "local", path } })).project.id;
}

const runner = (port: Partial<RunnerPort> = {}) =>
  ({ mcpProxyUrl: () => null, osSandbox: () => true, ...port }) as unknown as RunnerPort;

function options(id: string | null, port = runner()) {
  const launcher = new SessionLauncher({
    runner: port,
    projects,
    home: join(dir, "home"),
  } as unknown as LauncherDeps);
  return launcher.sessionOptions({ ...sampleSession, projectId: id });
}

describe("a project's agents in the OS sandbox", () => {
  it("is off for new projects and stays on once turned on", async () => {
    const id = await addProject("app");
    expect(projects.get(id).sandboxAgents).toBe(false);
    expect(options(id).sandbox).toBeUndefined();
    projects.update(id, { sandboxAgents: true });
    projects.update(id, { pinned: true });
    expect(projects.get(id).sandboxAgents).toBe(true);
  });

  it("can't be turned on where there is no sandbox, only off", async () => {
    const id = await addProject("app");
    problem = "Bubblewrap isn't installed";
    expect(() => projects.update(id, { sandboxAgents: true })).toThrow(
      expect.objectContaining({
        code: "sandbox_unavailable",
        message: expect.stringContaining("Bubblewrap isn't installed"),
      }),
    );
    expect(projects.update(id, { sandboxAgents: false }).sandboxAgents).toBe(false);
  });

  it("starts its sessions in one that hides the other projects", async () => {
    const id = await addProject("app");
    const other = await addProject("other");
    projects.update(id, { sandboxAgents: true });
    expect(options(id).sandbox).toEqual({ hide: [projects.get(other).path] });
    expect(options(other).sandbox).toBeUndefined();
    expect(options(null).sandbox).toBeUndefined();
  });

  it("refuses a runner too old to have one instead of starting without it", async () => {
    const id = await addProject("app");
    projects.update(id, { sandboxAgents: true });
    expect(() => options(id, runner({ osSandbox: () => false }))).toThrow(/too old/);
  });

  it("names the workspace roots to a runner with a disk of its own, not this one's folders", async () => {
    const id = await addProject("app");
    await addProject("other");
    projects.update(id, { sandboxAgents: true });
    const row = {
      workspaceRoot: "/srv/ws",
      createdAt: "x",
      updatedAt: "x",
      state: "ready",
      isBuiltin: false,
      isolationLevel: "app_guard_only",
    };
    database.db
      .insert(executionTargets)
      .values({ ...row, id: "ssh-1", name: "Box", kind: "ssh" } as never)
      .run();
    const remote = runner({ remote: () => ({ backend: "ssh" }) } as never);
    expect(agentSandbox(projects, projects.get(id), remote)).toEqual({
      sandbox: { hide: ["/srv/ws"] },
    });
  });

  it("adds none in a container, which is one already", async () => {
    const id = await addProject("app");
    projects.update(id, { sandboxAgents: true });
    const docker = runner({ remote: () => ({ backend: "docker" }), osSandbox: () => false });
    expect(agentSandbox(projects, projects.get(id), docker)).toEqual({});
  });

  it("is the owner's alone to change: the orchestrator has no way to", () => {
    expect(
      JSON.stringify(Object.keys((updateProject.input as never as { shape: object }).shape)),
    ).not.toContain("sandbox");
  });
});
