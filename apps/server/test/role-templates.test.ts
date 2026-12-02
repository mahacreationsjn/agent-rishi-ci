import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PlanningTeamDefinition,
  Project,
  RoleTemplateCatalogResponse,
} from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { removeTree } from "./support/remove-tree";

const token = "f".repeat(64);
let root: string;
let home: string;
let repo: string;
let server: RunningServer;

const yaml = (id: string) =>
  [
    "kind: role_template",
    "version: 1",
    `id: ${id}`,
    `name: ${id}`,
    "instructions: Read the project and report what it needs.",
    "model:",
    "  capability: reasoning",
    "rights: [read-repository]",
  ].join("\n");

function roleFile(dir: string, name: string, text: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "agent-rishi-roles-"));
  home = join(root, "home");
  repo = join(root, "project");
  mkdirSync(repo);
  server = await startServer({
    port: 0,
    dataDir: home,
    token,
    runner: false,
    secrets: "memory",
    checkSetupOnStart: false,
  });
  const now = new Date().toISOString();
  const project = Project.parse({
    id: "p1",
    kind: "local",
    name: "Example",
    slug: "example",
    path: repo,
    defaultBranch: null,
    defaultProvider: null,
    autonomy: null,
    timezone: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  });
  server.services.store.append([
    { type: "project.created", sessionId: null, payload: { project } },
  ]);
});

afterEach(async () => {
  await server?.close();
  await removeTree(root);
});

async function list(query = "") {
  return fetch(`${server.url}/api/role-templates${query}`, {
    headers: { authorization: `Bearer ${token}` },
  });
}

async function catalog(query = "") {
  const response = await list(query);
  expect(response.status).toBe(200);
  return RoleTemplateCatalogResponse.parse(await response.json());
}

describe("GET /api/role-templates", () => {
  it("lists built-in and local roles and includes repository files only for the selected project", async () => {
    roleFile(join(home, "teams"), "researcher.yaml", yaml("researcher"));
    roleFile(join(repo, ".agent-rishi", "teams"), "editor.yaml", yaml("editor"));
    roleFile(join(repo, ".agent-rishi", "teams"), "flow.yaml", "kind: team\nversion: 1\n");

    const local = await catalog();
    expect(local.templates.filter((role) => role.source === "builtin")).toHaveLength(9);
    expect(local.templates).toContainEqual(
      expect.objectContaining({
        source: "builtin",
        id: "factory-reviewer",
        runtimeRole: "agent",
        factoryRole: "reviewer",
      }),
    );
    expect(local.templates.filter((role) => role.source === "home_file")).toMatchObject([
      { scope: "personal", template: { id: "researcher", rights: ["read-repository"] } },
    ]);
    expect(local.templates.some((role) => role.source === "project_file")).toBe(false);

    const project = await catalog("?projectId=p1");
    expect(project.errors).toEqual([]);
    expect(project.templates.filter((role) => role.source === "project_file")).toMatchObject([
      { scope: "personal", projectId: "p1", file: "editor.yaml", template: { id: "editor" } },
    ]);
    expect((await list("?projectId=missing")).status).toBe(404);
    expect((await fetch(`${server.url}/api/role-templates`)).status).toBe(401);
  });

  it("reports malformed definitions and ignores ambiguous or reserved IDs", async () => {
    roleFile(join(home, "teams"), "editor.yaml", yaml("editor"));
    const folder = join(repo, ".agent-rishi", "teams");
    roleFile(folder, "also-editor.yaml", yaml("editor"));
    roleFile(folder, "agent.yaml", yaml("agent"));
    roleFile(folder, "invalid.yaml", "kind: [");
    roleFile(
      folder,
      "alias.yaml",
      `${yaml("alias")}
vaultGrants: &items []
report: *items`,
    );
    roleFile(folder, "planner.yaml", yaml("planner"));

    const result = await catalog("?projectId=p1");
    expect(result.templates.filter((role) => role.source !== "builtin")).toMatchObject([
      { template: { id: "planner" } },
    ]);
    expect(result.errors.map((entry) => entry.origin.file).sort()).toEqual([
      "agent.yaml",
      "alias.yaml",
      "also-editor.yaml",
      "editor.yaml",
      "invalid.yaml",
    ]);
  });

  it("reports a linked teams directory without reading files from its destination", async () => {
    const outside = join(root, "other");
    roleFile(outside, "external.yaml", yaml("external"));
    mkdirSync(join(repo, ".agent-rishi"));
    symlinkSync(outside, join(repo, ".agent-rishi", "teams"), "junction");

    const result = await catalog("?projectId=p1");
    expect(result.templates.every((role) => role.source === "builtin")).toBe(true);
    expect(result.errors).toMatchObject([
      { origin: { source: "project_file", projectId: "p1", file: ".agent-rishi/teams" } },
    ]);
  });
});

describe("GET /api/teams/planning", () => {
  it("requires authentication and serves the approved review limits and owner gate", async () => {
    const url = `${server.url}/api/teams/planning`;
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    const team = PlanningTeamDefinition.parse(await response.json());
    expect(team.steps[1]).toMatchObject({
      roundsPerCycle: 3,
      additionalAutomaticCycles: 1,
      onExhausted: "queue",
      differentProvider: true,
    });
    expect(team.steps[3].actions).toEqual(["approve", "revise_plan", "reduce_budget", "cancel"]);
    expect(team.steps[4].role).toBe("task-manager");
  });
});
