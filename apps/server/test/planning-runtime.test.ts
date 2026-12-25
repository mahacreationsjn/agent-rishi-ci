import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connection, ProviderInfo } from "@agent-rishi/contracts";
import {
  type GithubIssue,
  type PlanningModelStage,
  PlanningRun,
  Project,
  planningApprovalInboxId,
} from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunningServer, startServer } from "../src";
import { RoutingService } from "../src/services/models/routing";
import { savePlanningDocument } from "../src/services/teams/planning-document";
import { type PlanningGithub, taskMarker } from "../src/services/teams/planning-issues";
import { type PlanningModels, SessionPlanningModels } from "../src/services/teams/planning-models";
import { PlanningService } from "../src/services/teams/planning-service";
import { latest } from "../src/services/teams/planning-state";
import { removeTree } from "./support/remove-tree";

const token = "f".repeat(64);
let root: string;
let server: RunningServer;
let planning: PlanningService | undefined;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "agent-rishi-planning-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  server = await startServer({
    port: 0,
    dataDir: join(root, "home"),
    token,
    runner: false,
    secrets: "memory",
    checkSetupOnStart: false,
  });
  await server.services.planning.stop();
  const now = new Date().toISOString();
  const project = Project.parse({
    id: "p",
    name: "Planning",
    slug: "planning",
    path: repo,
    kind: "github",
    github: {
      owner: "test",
      repo: "example",
      remoteUrl: "https://github.com/test/example",
      defaultBranch: "main",
    },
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
  await planning?.stop();
  planning = undefined;
  await server?.close();
  await removeTree(root);
});

function attach(models: PlanningModels, github: PlanningGithub) {
  const { db, store, projects, inbox } = server.services;
  const result = new PlanningService({
    home: join(root, "home"),
    db,
    store,
    projects,
    inbox,
    models,
    github,
  });
  result.start();
  planning = result;
  return result;
}

function report(stage: PlanningModelStage, run: PlanningRun, reject: boolean): unknown {
  const version = latest(run, "plan")?.report.planVersion ?? 0;
  switch (stage) {
    case "research":
      return { problem: run.goal, findings: [], constraints: [], openQuestions: [] };
    case "plan":
      return {
        planVersion: version + 1,
        goal: run.goal,
        inScope: ["Base and dependent work"],
        outOfScope: [],
        tasks: [
          {
            taskKey: "ship",
            title: "Ship",
            description: "Deliver work",
            acceptanceCriteria: ["Works"],
            dependencies: ["base"],
          },
          {
            taskKey: "base",
            title: "Base",
            description: `Build base revision ${version + 1}`,
            acceptanceCriteria: ["Works"],
            dependencies: [],
          },
        ],
        risks: ["Scheduling"],
        questionResolutions: [],
        addressedFindingIds:
          latest(run, "review")?.report.blockingFindings.map(({ id }) => id) ?? [],
      };
    case "review":
      return {
        planVersion: version,
        verdict: reject ? "changes_requested" : "approved",
        summary: "Review",
        blockingFindings: reject
          ? [
              {
                id: "base-1",
                reason: "Base needs revision",
                taskKey: "base",
                requiredChange: "Revise the base description",
              },
            ]
          : [],
      };
    case "estimate":
      return {
        planVersion: version,
        estimateVersion: (latest(run, "estimate")?.report.estimateVersion ?? 0) + 1,
        costByTaskUsd: ["base", "ship"].map((taskKey) => ({ taskKey, costUsd: 2 })),
        estimatedRangeUsd: { low: 4, high: 5 },
        requestedCapUsd: run.targetBudgetUsd ?? 10,
        assumptions: ["Two tasks"],
        modelPlan: ["base", "ship"].map((taskKey) => ({
          taskKey,
          source: "sign-in:codex",
          model: "default",
        })),
      };
  }
}

function fakeModels({ reject = false, holdReview = false } = {}) {
  let held = holdReview;
  const results = new Map<string, ReturnType<PlanningModels["observe"]>>();
  const starts: Array<{ stage: PlanningModelStage; provider: string }> = [];
  const port: PlanningModels = {
    choose: (run) => ({
      target: {
        provider: run.stage === "review" ? "claude" : "codex",
        model: null,
        connectionId: null,
      },
    }),
    start: async (run, stage, target) => {
      starts.push({ stage, provider: target.provider });
      results.set(
        run.active?.sessionId ?? "",
        stage === "review" && held
          ? { state: "held" }
          : {
              state: "finished",
              provider: target.provider,
              report: report(stage, run, reject),
            },
      );
    },
    observe: (id) => results.get(id) ?? { state: "missing" },
    retire: async () => {},
  };
  return {
    port,
    starts,
    release(run: PlanningRun) {
      held = false;
      results.set(run.active?.sessionId ?? "", {
        state: "finished",
        provider: "claude",
        report: report("review", run, reject),
      });
    },
  };
}

function fakeGithub() {
  const createIssue = vi.fn<PlanningGithub["createIssue"]>();
  const findIssueByMarker = vi.fn<PlanningGithub["findIssueByMarker"]>().mockResolvedValue(null);
  const port: PlanningGithub = { createIssue, findIssueByMarker };
  return { createIssue, findIssueByMarker, port };
}

function usePlainWorkspace() {
  const { store, projects } = server.services;
  store.append([
    {
      type: "project.updated",
      sessionId: null,
      payload: {
        project: Project.parse({
          ...projects.get("p"),
          kind: "local",
          github: undefined,
          isGitRepo: false,
        }),
      },
    },
  ]);
}

const receipt = (number: number) =>
  ({ number, url: `https://github.com/test/example/issues/${number}` }) as GithubIssue;
const waitFor = { timeout: 9_000, interval: 25 };
const status = (service: PlanningService, id: string) => service.get(id).status;

describe("Planning Team runtime", () => {
  it("preserves a held review across service restart and gates dependency-ordered issues on exact approval", async () => {
    const models = fakeModels({ holdReview: true });
    const github = fakeGithub();
    github.createIssue.mockResolvedValueOnce(receipt(21)).mockResolvedValueOnce(receipt(22));
    let service = attach(models.port, github.port);
    const run = service.create("p", { goal: "Plan work" });
    await expect.poll(() => status(service, run.id), waitFor).toBe("waiting_budget");
    const held = service.get(run.id);
    expect(held.reviewsDispatched).toBe(0);
    expect(models.starts.filter(({ stage }) => stage === "review")).toHaveLength(1);
    await service.stop();
    models.release(held);
    service = attach(models.port, github.port);
    await expect.poll(() => status(service, run.id), waitFor).toBe("awaiting_approval");
    expect(github.createIssue).not.toHaveBeenCalled();
    const ready = PlanningRun.parse(service.get(run.id));
    expect(ready.reviewsDispatched).toBe(1);
    expect(ready.reports.map(({ roleId }) => roleId)).toEqual([
      "researcher",
      "planner",
      "reviewer",
      "budget-estimator",
    ]);
    expect(latest(ready, "review")?.inputReportIds).toContain(latest(ready, "plan")?.id);
    const cardId = planningApprovalInboxId(run.id);
    expect(server.services.inbox.get(cardId)).toMatchObject({ status: "open", requestId: "1:1" });
    expect(() =>
      service.approve(run.id, {
        action: "approve",
        planVersion: 2,
        estimateVersion: 1,
        approvedCapUsd: 8,
      }),
    ).toThrow("superseded");
    service.approve(run.id, {
      action: "reduce_budget",
      planVersion: 1,
      estimateVersion: 1,
      targetBudgetUsd: 8,
    });
    await expect.poll(() => server.services.inbox.get(cardId).requestId, waitFor).toBe("1:2");
    expect(() =>
      service.approve(run.id, {
        action: "approve",
        planVersion: 1,
        estimateVersion: 1,
        approvedCapUsd: 8,
      }),
    ).toThrow("superseded");
    service.approve(run.id, {
      action: "approve",
      planVersion: 1,
      estimateVersion: 2,
      approvedCapUsd: 8,
    });
    await expect.poll(() => status(service, run.id), waitFor).toBe("completed");
    expect(server.services.inbox.get(cardId).status).toBe("resolved");
    expect(github.createIssue.mock.calls.map(([, issue]) => issue.title)).toEqual(["Base", "Ship"]);
    expect(github.createIssue.mock.calls[1]?.[1].body).toContain("- #21");
    expect(latest(service.get(run.id), "issues")?.report.pendingTasks).toEqual([]);
  }, 15_000);

  it("shows all that approval publishes and where, and asks again when the project moved", async () => {
    const github = fakeGithub();
    const service = attach(fakeModels().port, github.port);
    const run = service.create("p", { goal: "Plan work" });
    await expect.poll(() => status(service, run.id), waitFor).toBe("awaiting_approval");
    const card = () => server.services.inbox.get(planningApprovalInboxId(run.id));
    await expect.poll(() => card().status, waitFor).toBe("open");
    const plan = latest(service.get(run.id), "plan")?.report;
    for (const task of plan?.tasks ?? []) {
      expect(card().body).toContain(task.description);
      for (const criterion of task.acceptanceCriteria) expect(card().body).toContain(criterion);
    }
    expect(card().body).toContain("test/example");

    const { store, projects } = server.services;
    const before = projects.get("p");
    const project = Project.parse({
      ...before,
      github: {
        owner: "someone",
        repo: "else",
        remoteUrl: "https://github.com/someone/else.git",
        defaultBranch: "main",
      },
    });
    store.append([{ type: "project.updated", sessionId: null, payload: { project } }]);
    const approve = {
      action: "approve",
      planVersion: 1,
      estimateVersion: 1,
      approvedCapUsd: 8,
    } as const;
    expect(() => service.approve(run.id, approve)).toThrow(/now uses someone\/else/);
    expect(github.createIssue).not.toHaveBeenCalled();
    expect(status(service, run.id)).toBe("awaiting_approval");
    expect(service.get(run.id).askedRepository).toBe("someone/else");
  }, 15_000);

  it("retains a plain workspace handoff across approval and restart without calling GitHub", async () => {
    const githubProject = server.services.projects.get("p");
    usePlainWorkspace();
    const models = fakeModels();
    const github = fakeGithub();
    let service = attach(models.port, github.port);
    const run = service.create("p", { goal: "Plan a document rollout" });
    const path = `plans/${run.id}.md`;
    const folder = githubProject.path;
    const approvalId = planningApprovalInboxId(run.id);
    await expect.poll(() => status(service, run.id), waitFor).toBe("awaiting_approval");
    expect(existsSync(join(folder, path))).toBe(false);
    expect(server.services.inbox.get(approvalId).body).toContain("Markdown plan");

    await service.stop();
    server.services.store.append([
      { type: "project.updated", sessionId: null, payload: { project: githubProject } },
    ]);
    const approved = service.approve(run.id, {
      action: "approve",
      planVersion: 1,
      estimateVersion: 1,
      approvedCapUsd: 8,
    });
    expect(approved).toMatchObject({ stage: "document", approvedRepository: null });
    expect(server.services.inbox.get(approvalId).status).toBe("resolved");

    // Simulate an interruption after publishing the file and before projecting completion.
    expect(savePlanningDocument(approved, folder, join(root, "home"))).toBe(path);
    const bytes = readFileSync(join(folder, path), "utf8");
    service = attach(models.port, github.port);
    await expect.poll(() => status(service, run.id), waitFor).toBe("completed");
    const completed = service.get(run.id);
    expect(PlanningRun.parse(JSON.parse(JSON.stringify(completed)))).toEqual(completed);
    expect(completed.workspaceOutput?.path).toBe(path);
    expect(readFileSync(join(folder, path), "utf8")).toBe(bytes);
    expect(bytes).toContain("Plan a document rollout");
    expect(bytes).toContain("Approved cap USD 8");
    expect(bytes).toContain("Depends on base");
    expect(bytes).toContain("- [ ] Works");
    expect(readdirSync(join(folder, "plans"))).toEqual([`${run.id}.md`]);
    expect(github.createIssue).not.toHaveBeenCalled();
    expect(github.findIssueByMarker).not.toHaveBeenCalled();
    expect(latest(completed, "issues")).toBeUndefined();
  });

  it("retries a pre-upgrade workspace run without overwriting an existing file or requesting approval again", async () => {
    usePlainWorkspace();
    const models = fakeModels();
    const github = fakeGithub();
    const service = attach(models.port, github.port);
    const run = service.create("p", { goal: "Plan a document rollout" });
    await expect.poll(() => status(service, run.id), waitFor).toBe("awaiting_approval");
    const legacy = service.get(run.id);
    delete legacy.workspaceOutput;
    server.services.store.append([
      { type: "planning_run.updated", sessionId: null, payload: { run: legacy } },
    ]);
    const folder = server.services.projects.get("p").path;
    const plans = join(folder, "plans");
    const dest = join(plans, `${run.id}.md`);
    mkdirSync(plans);
    writeFileSync(dest, "Existing notes");
    const approved = service.approve(run.id, {
      action: "approve",
      planVersion: 1,
      estimateVersion: 1,
      approvedCapUsd: 8,
    });
    await expect.poll(() => status(service, run.id), waitFor).toBe("queued");
    expect(service.get(run.id).reason).toBe("planning_document_failed");
    expect(readFileSync(dest, "utf8")).toBe("Existing notes");
    renameSync(dest, join(plans, "notes.md"));
    service.resume(run.id, {});
    await expect.poll(() => status(service, run.id), waitFor).toBe("completed");
    expect(service.get(run.id).approval).toEqual(approved.approval);
    expect(readFileSync(dest, "utf8")).toContain("# Approved plan");
    expect(models.starts).toHaveLength(4);
    expect(github.createIssue).not.toHaveBeenCalled();
  });

  it("keeps six rejected reviews queued and leaves attempts intact across restart", async () => {
    const models = fakeModels({ reject: true });
    const github = fakeGithub();
    let service = attach(models.port, github.port);
    const run = service.create("p", { goal: "Bound review cycles" });
    await expect
      .poll(() => models.starts.filter(({ stage }) => stage === "review").length, waitFor)
      .toBe(6);
    await expect.poll(() => status(service, run.id), waitFor).toBe("queued");
    const queued = service.get(run.id);
    expect(queued).toMatchObject({
      stage: "research",
      reviewsDispatched: 3,
      automaticCycles: 1,
      reason: "review_cycle_complete",
    });
    expect(queued.reports.filter(({ kind }) => kind === "review")).toHaveLength(6);
    await service.stop();
    service = attach(models.port, github.port);
    expect(service.get(run.id)).toEqual(queued);
    expect(models.starts.filter(({ stage }) => stage === "review")).toHaveLength(6);
    expect(github.createIssue).not.toHaveBeenCalled();
  }, 15_000);

  it("looks up an ambiguous write after restart and never creates the same task twice", async () => {
    const models = fakeModels();
    const github = fakeGithub();
    github.createIssue
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce(receipt(44));
    let service = attach(models.port, github.port);
    const run = service.create("p", { goal: "Write once" });
    await expect.poll(() => status(service, run.id), waitFor).toBe("awaiting_approval");
    service.approve(run.id, {
      action: "approve",
      planVersion: 1,
      estimateVersion: 1,
      approvedCapUsd: 8,
    });
    await expect
      .poll(() => service.get(run.id).reason, waitFor)
      .toBe("awaiting_issue_reconciliation");
    await expect.poll(() => github.findIssueByMarker.mock.calls.length, waitFor).toBe(1);
    expect(github.createIssue).toHaveBeenCalledTimes(1);
    await service.stop();
    github.findIssueByMarker.mockResolvedValue(receipt(43));
    service = attach(models.port, github.port);
    await expect.poll(() => status(service, run.id), waitFor).toBe("completed");
    expect(github.findIssueByMarker).toHaveBeenCalledWith("p", taskMarker(run.id, "base"));
    expect(github.createIssue.mock.calls.map(([, issue]) => issue.title)).toEqual(["Base", "Ship"]);
    expect(github.createIssue.mock.calls[1]?.[1].body).toContain("#43");
  }, 15_000);

  it("groups model-unavailable runs into one notice without claiming a review", async () => {
    const models = fakeModels();
    models.port.choose = (run) =>
      run.stage === "review"
        ? { status: "waiting_model", reason: "different_provider_required" }
        : { target: { provider: "codex", model: null, connectionId: null } };
    const service = attach(models.port, fakeGithub().port);
    const one = service.create("p", { goal: "First" });
    const two = service.create("p", { goal: "Second" });
    const notices = () =>
      server.services.inbox.list().filter(({ kind }) => kind === "planning_model_wait");
    await expect.poll(() => notices()[0]?.body, waitFor).toContain("2 planning runs queued.");
    expect(notices()).toHaveLength(1);
    expect([one, two].map(({ id }) => service.get(id).reviewsDispatched)).toEqual([0, 0]);
    expect(models.starts.some(({ stage }) => stage === "review")).toBe(false);
  }, 15_000);

  it("routes the reviewer away from Planner and sends a structured read-only session request", async () => {
    const { db, sessionRepo, runner, sessions, settings, models, projects } = server.services;
    const providers = ["codex", "claude"].map(
      (id) =>
        ({
          id,
          displayName: id,
          models: [],
          capabilities: { readOnly: true },
        }) as unknown as ProviderInfo,
    );
    const connected = vi.spyOn(runner, "isConnected").mockReturnValue(true);
    const loaded = vi.spyOn(runner, "providers").mockReturnValue(providers);
    const check = vi.spyOn(models, "refusal").mockReturnValue(null);
    const start = vi
      .spyOn(sessions, "start")
      .mockResolvedValue({ status: "started", sessionId: "review-session" });
    try {
      const request = server.services.planning.create("p", { goal: "Use a second provider" });
      const run: PlanningRun = {
        ...request,
        stage: "review",
        planProvider: "codex",
        active: { sessionId: "review-session", counted: false },
      };
      const routing = new RoutingService({
        settings: () => settings.get(),
        providers: () => providers,
        connected: () => true,
        connections: () => [],
        refusal: () => null,
      });
      const adapter = new SessionPlanningModels({
        db,
        repo: sessionRepo,
        runner,
        sessions,
        models,
        routing,
        toolKindsRequired: () => false,
      });
      const selection = adapter.choose(run, projects.get("p"));
      expect(selection).toMatchObject({ target: { provider: "claude" } });
      if (!("target" in selection)) throw new Error("No reviewer selected");
      await adapter.start(run, "review", selection.target);
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "claude",
          autonomy: "read_only",
          workKey: "planning-step:review-session",
          input: expect.objectContaining({ text: expect.stringContaining("blockingFindings") }),
        }),
        {
          reservedSessionId: "review-session",
          team: { teamId: "planning", runId: run.id, roleId: "reviewer" },
        },
      );
    } finally {
      start.mockRestore();
      check.mockRestore();
      loaded.mockRestore();
      connected.mockRestore();
    }
  });

  it("passes over a connection at its usage limit when no routing list is set", () => {
    const { db, sessionRepo, runner, sessions, settings, models, projects } = server.services;
    const providers = [
      { id: "opencode", displayName: "OpenCode", models: [], capabilities: { readOnly: true } },
    ] as unknown as ProviderInfo[];
    const connections = ["one", "two"].map((id) => ({
      id,
      name: id,
      provider: "openrouter",
      level: "verified",
      models: [{ id: "m", toolCheck: { result: "passed" } }],
    })) as unknown as Connection[];
    const limited = new Set<string>();
    const spies = [
      vi.spyOn(runner, "isConnected").mockReturnValue(true),
      vi.spyOn(runner, "providers").mockReturnValue(providers),
      vi.spyOn(runner, "apiConnections").mockReturnValue(true),
      vi.spyOn(models, "refusal").mockReturnValue(null),
    ];
    try {
      const adapter = new SessionPlanningModels({
        db,
        repo: sessionRepo,
        runner,
        sessions,
        models,
        routing: new RoutingService({
          settings: () => settings.get(),
          providers: () => providers,
          connected: () => true,
          connections: () => connections,
          refusal: () => null,
          limited: (source) => (limited.has(source) ? { until: null } : null),
        }),
        connections: () => connections,
        toolKindsRequired: () => false,
      });
      const run = server.services.planning.create("p", { goal: "Plan around a limit" });
      const choose = () => adapter.choose(run, projects.get("p"));
      expect(choose()).toMatchObject({ target: { connectionId: "one" } });
      limited.add("connection:one");
      expect(choose()).toMatchObject({ target: { connectionId: "two" } });
      limited.add("connection:two").add("sign-in:opencode");
      expect(choose()).toMatchObject({ status: "waiting_model" });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("requires owner authentication for access to run and approval endpoints", async () => {
    const path = `${server.url}/api/projects/p/teams/planning/runs`;
    const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
    expect((await fetch(path)).status).toBe(401);
    const res = await fetch(path, {
      method: "POST",
      headers,
      body: JSON.stringify({ goal: "Start via API" }),
    });
    expect(res.status).toBe(201);
    const run = PlanningRun.parse(await res.json());
    expect(server.services.orchestration.projectStatus("p").planning?.[0]?.id).toBe(run.id);
    const approvalPath = `${server.url}/api/teams/planning/runs/${run.id}/approval`;
    const decision = { action: "approve", planVersion: 1, estimateVersion: 1, approvedCapUsd: 2 };
    expect(
      (await fetch(approvalPath, { method: "POST", body: JSON.stringify(decision) })).status,
    ).toBe(401);
    expect(
      (await fetch(approvalPath, { method: "POST", headers, body: JSON.stringify(decision) }))
        .status,
    ).toBe(409);
  });
});
