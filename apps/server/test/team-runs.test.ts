import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Project, TeamRun, type TeamSession, teamApprovalInboxId } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { type RunningServer, startServer } from "../src";
import { usageLedger } from "../src/db/schema";
import type { TeamModelObservation } from "../src/services/teams/planning-models";
import { declaredTeamHolds } from "../src/services/teams/team-budgets";
import { TeamCatalog } from "../src/services/teams/team-catalog";
import { TeamService } from "../src/services/teams/team-service";
import { removeTree } from "./support/remove-tree";

const token = "e".repeat(64);
const projectId = "p";
const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
const projectBase = `/api/projects/${projectId}`;
let root: string;
let home: string;
let definitions: string;
let server: RunningServer;
let worker: TeamService | undefined;
const wait = { timeout: 8_000, interval: 25 };

function write(name: string, value: unknown) {
  writeFileSync(join(definitions, `${name}.yaml`), stringify(value));
}
const role = (id: string) => ({
  kind: "role_template",
  version: 1,
  id,
  name: id,
  instructions: "Check the facts",
  model: { capability: "code-agent" },
  rights: ["read-repository"],
  report:
    id === "reviewer"
      ? [{ name: "accepted", type: "boolean" }]
      : [{ name: "notes", type: "string" }],
});
const definition = {
  kind: "team",
  version: 1,
  id: "design",
  name: "Design review",
  budget: { limitUsd: 2 },
  steps: [
    { kind: "role", id: "research", role: "researcher" },
    {
      kind: "review_loop",
      id: "review",
      planner: "planner",
      reviewer: "reviewer",
      maxRounds: 2,
      approveField: "accepted",
      inputs: ["research"],
    },
    { kind: "owner_approval", id: "sign-off", title: "Approve design" },
    { kind: "role", id: "summary", role: "summarizer", inputs: ["review"] },
  ],
};
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "agent-rishi-yaml-team-"));
  home = join(root, "home");
  const repo = join(root, "repo");
  definitions = join(repo, ".agent-rishi", "teams");
  mkdirSync(definitions, { recursive: true });
  for (const id of ["researcher", "planner", "reviewer", "summarizer"]) write(id, role(id));
  write("design", definition);
  server = await startServer({
    port: 0,
    dataDir: home,
    token,
    runner: false,
    secrets: "memory",
    checkSetupOnStart: false,
  });
  await server.services.teams.stop();
  const now = new Date().toISOString();
  const project = Project.parse({
    id: projectId,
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
  });
  server.services.store.append([
    { type: "project.created", sessionId: null, payload: { project } },
  ]);
});

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  await server?.close();
  await removeTree(root);
});

function scripted(reject = false) {
  const results = new Map<string, TeamModelObservation>();
  const starts: Array<{ sessionId: string; team: TeamSession; prompt: string; provider: string }> =
    [];
  return {
    starts,
    models: {
      chooseRole: (_project: unknown, request: { excluded: readonly string[] }) => ({
        target: {
          provider: request.excluded.includes("codex") ? "claude" : "codex",
          model: null,
          connectionId: null,
        },
      }),
      startRole: async (
        request: { sessionId: string; team: TeamSession; prompt: string },
        { provider }: { provider: string },
      ) => {
        starts.push({ ...request, provider });
        results.set(request.sessionId, {
          state: "finished",
          provider,
          report:
            request.team.roleId === "reviewer" ? { accepted: !reject } : { notes: "Evidence" },
        });
      },
      observe: (id: string): TeamModelObservation => results.get(id) ?? { state: "missing" },
      retire: async () => {},
    },
  };
}

function attach(models: ReturnType<typeof scripted>["models"]) {
  const { db, store, projects, inbox, roleTemplates, usage } = server.services;
  worker = new TeamService({
    db,
    store,
    projects,
    inbox,
    models,
    catalog: new TeamCatalog(home, projects, roleTemplates),
    release: () => {},
    limits: (team) => declaredTeamHolds(db, team, { prices: [], today: usage.today() }),
  });
  worker.start();
  return worker;
}

async function post(path: string, data: unknown): Promise<Response> {
  return fetch(`${server.url}${path}`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify(data),
  });
}

describe("YAML team runs", () => {
  it("snapshots declarations and carries approved loop reports through a restart and owner gate", async () => {
    const model = scripted();
    let service = attach(model.models);
    const response = await post(`${projectBase}/teams/design/runs`, { goal: "Review the design" });
    expect(response.status).toBe(201);
    const run = TeamRun.parse(await response.json());
    await expect.poll(() => service.get(run.id).status, wait).toBe("awaiting_approval");
    const pending = service.get(run.id);
    expect(model.starts.map(({ provider }) => provider)).toEqual(["codex", "codex", "claude"]);
    const item = server.services.inbox.get(teamApprovalInboxId(run.id));
    expect(item).toMatchObject({ kind: "team_approval", requestId: pending.gateId });
    expect(
      (await post(`/api/teams/runs/${run.id}/decision`, { gateId: "stale", action: "approve" }))
        .status,
    ).toBe(409);
    write("summarizer", { ...role("summarizer"), rights: ["write-code"] });
    await service.stop();
    service = attach(model.models);
    expect(service.get(run.id).roles.find(({ id }) => id === "summarizer")?.rights).toEqual([
      "read-repository",
    ]);
    expect(
      (
        await post(`/api/teams/runs/${run.id}/decision`, {
          gateId: pending.gateId,
          action: "approve",
        })
      ).status,
    ).toBe(200);
    await expect.poll(() => service.get(run.id).status, wait).toBe("completed");
    const reports = TeamRun.parse(service.get(run.id)).reports;
    expect(reports.at(-1)?.inputReportIds).toEqual(reports.slice(1, 3).map(({ id }) => id));
    expect(server.services.inbox.get(item.id).status).toBe("resolved");
  }, 15_000);

  it("queues a rejected loop at its review limit", async () => {
    const model = scripted(true);
    const service = attach(model.models);
    const run = service.create(projectId, "design", "Require a review");
    await expect.poll(() => service.get(run.id).reason, wait).toBe("review_limit");
    expect(service.get(run.id)).toMatchObject({
      status: "queued",
      loop: { phase: "plan", reviews: 2 },
    });
    expect(model.starts.filter(({ team }) => team.roleId === "reviewer")).toHaveLength(2);
  });

  it("reports conflicting declarations and refuses rights a YAML team cannot use", async () => {
    write("reviewer", { ...role("reviewer"), rights: ["create-github-issues"] });
    const entry = server.services.teams.catalog(projectId).teams[0];
    expect(entry?.unavailable).toContain("rights");
    expect(
      (await post(`${projectBase}/teams/design/runs`, { goal: "Apply the design" })).status,
    ).toBe(409);
    write("copy", definition);
    const catalog = server.services.teams.catalog(projectId);
    expect(catalog.teams).toEqual([]);
    expect(catalog.errors).toHaveLength(2);
  });

  it("charges a declared run and its configured daily team budget across role sessions", async () => {
    const service = server.services.teams;
    const run = service.create(projectId, "design", "Bound costs");
    const now = new Date().toISOString();
    const { db, usage } = server.services;
    for (const [index, teamRoleId] of ["researcher", "planner"].entries()) {
      db.insert(usageLedger)
        .values({
          sessionId: `s${index}`,
          turnId: "t",
          threadId: "root",
          projectId,
          role: "agent",
          source: "pm",
          provider: "codex",
          model: "default",
          teamId: "design",
          teamRunId: run.id,
          teamRoleId,
          reportedCostUsd: 1,
          ts: now,
          updatedAt: now,
        })
        .run();
    }
    const team = { teamId: "design", runId: run.id, roleId: "reviewer" };
    expect(declaredTeamHolds(db, team, { prices: [], today: usage.today() })[0]?.spentUsd).toBe(2);
    usage.addBudget({
      projectId,
      teamId: "design",
      teamRunId: run.id,
      period: "daily",
      limitUsd: 2,
    });
    const target = {
      projectId,
      role: "agent" as const,
      connection: "sign-in:codex",
      sessionId: null,
    };
    expect(usage.budgetGate({ ...target, team })).toHaveLength(1);
    expect(usage.budgetGate(target)).toEqual([]);
    expect(usage.budgetGate({ ...target, team: { ...team, runId: "another-run" } })).toEqual([]);
  });
});
