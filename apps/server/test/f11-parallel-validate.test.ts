import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ModelInfo,
  Project,
  RoleTemplateFile,
  TeamDefinitionFile,
  type TeamRun,
} from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { selectDistinctFamilyModels } from "../src/services/teams/parallel-families";
import {
  aggregateValidationReports,
  driveParallelValidation,
} from "../src/services/teams/parallel-validate";
import type { TeamModelObservation } from "../src/services/teams/planning-models";

const NOW = "2026-12-12T10:00:00.000Z";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const catalog: ModelInfo[] = [
  { id: "gpt-6-luna", label: "GPT 6 Luna", efforts: [], isDefault: true },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", efforts: [], isDefault: false },
  { id: "glm-5.3-flash", label: "GLM 5.3 Flash", efforts: [], isDefault: false },
];

const validatorRole = RoleTemplateFile.parse({
  kind: "role_template",
  version: 1,
  id: "validator",
  name: "Validator",
  instructions: "Validate the idea independently.",
  model: { capability: "reasoning" },
  rights: ["read-repository"],
  report: [
    { name: "stance", type: "string", required: true },
    { name: "confidence", type: "number", required: true },
    { name: "evidence", type: "string", required: true },
    { name: "assumptions", type: "string", required: true },
    { name: "summary", type: "string", required: true },
  ],
});

const definition = TeamDefinitionFile.parse({
  kind: "team",
  version: 1,
  id: "decision-intel",
  name: "Decision Intelligence",
  steps: [
    {
      kind: "parallel_validate",
      id: "validate",
      role: "validator",
      families: ["gpt", "claude", "glm"],
    },
    { kind: "owner_approval", id: "approve", title: "Owner Decision Gate" },
  ],
});

function makeProjectEnv() {
  const dir = mkdtempSync(join(tmpdir(), "agent-rishi-f11-val-"));
  dirs.push(dir);
  const project = Project.parse({
    id: "p1",
    name: "Shop",
    slug: "shop",
    path: dir,
    kind: "local",
    defaultBranch: "main",
    defaultProvider: "opencode",
    autonomy: "auto",
    timezone: "UTC",
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  });
  return { project };
}

function baseRun(): TeamRun {
  return {
    id: "run-1",
    projectId: "p1",
    definition,
    roles: [validatorRole],
    goal: "Validate AI invoice automation SaaS",
    context: [],
    step: 0,
    status: "ready",
    reason: null,
    reports: [],
    loop: { phase: "plan", reviews: 0 },
    active: null,
    parallel: null,
    gateId: null,
    approvals: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe("F11.1 Parallel Multi-Model Validation & Aggregator", () => {
  it("selects distinct runtime model families and fails closed when a family is missing", () => {
    const selected = selectDistinctFamilyModels(catalog, ["gpt", "claude", "glm"]);
    expect(selected?.get("gpt")?.id).toBe("gpt-6-luna");
    expect(selected?.get("claude")?.id).toBe("claude-haiku-5-5");
    expect(selected?.get("glm")?.id).toBe("glm-5.3-flash");

    const missing = selectDistinctFamilyModels(catalog.slice(0, 2), ["gpt", "claude", "glm"]);
    expect(missing).toBeNull();
  });

  it("AT-1: aggregates validator outputs preserving Evidence, Assumptions, Confidence, and explicit Disagreements", () => {
    const agg = aggregateValidationReports([
      {
        family: "gpt",
        model: "gpt-6-luna",
        provider: "opencode",
        sessionId: "s1",
        status: "completed",
        counted: true,
        error: null,
        report: {
          stance: "support",
          confidence: 0.85,
          evidence: "Strong SMB demand; Existing API ecosystem",
          assumptions: "CAC under $200",
          summary: "Viable niche.",
        },
      },
      {
        family: "claude",
        model: "claude-haiku-5-5",
        provider: "opencode",
        sessionId: "s2",
        status: "completed",
        counted: true,
        error: null,
        report: {
          stance: "caution",
          confidence: 0.55,
          evidence: "Crowded market",
          assumptions: "CAC under $200; High retention",
          summary: "Differentiation risk.",
        },
      },
      {
        family: "glm",
        model: "glm-5.3-flash",
        provider: "opencode",
        sessionId: "s3",
        status: "completed",
        counted: true,
        error: null,
        report: {
          stance: "reject",
          confidence: 0.4,
          evidence: "Incumbent bundling",
          assumptions: "Zero switching cost",
          summary: "Hard to compete.",
        },
      },
    ]);

    expect(agg.consensus).toBe("divergent");
    expect(agg.evidence).toEqual([
      "Strong SMB demand",
      "Existing API ecosystem",
      "Crowded market",
      "Incumbent bundling",
    ]);
    expect(agg.assumptions).toEqual(["CAC under $200", "High retention", "Zero switching cost"]);
    expect(agg.disagreements.length).toBeGreaterThanOrEqual(2);
    expect(agg.disagreements.some((d) => d.topic === "overall_stance")).toBe(true);
    expect(agg.disagreements.some((d) => d.topic === "confidence_spread")).toBe(true);
    expect(agg.validators).toHaveLength(3);
  });

  it("AT-1 & AT-2: launches 3 distinct families concurrently and retries only failed slots idempotently", async () => {
    const { project } = makeProjectEnv();
    let currentRun = baseRun();
    const started: Array<{ sessionId: string; model: string | null }> = [];
    const observations = new Map<string, TeamModelObservation>();
    const retired: string[] = [];

    const deps = {
      models: {
        chooseRole: () => ({
          target: {
            provider: "opencode" as const,
            model: "gpt-6-luna",
            connectionId: null,
            profileId: null,
          },
        }),
        startRole: async (req: { sessionId: string }, target: { model: string | null }) => {
          started.push({ sessionId: req.sessionId, model: target.model });
          observations.set(req.sessionId, { state: "started" });
        },
        observe: (sessionId: string): TeamModelObservation =>
          observations.get(sessionId) ?? { state: "missing" },
        retire: async (sessionId: string) => {
          retired.push(sessionId);
        },
      },
      availableModels: () => catalog,
      limits: () => [],
      save: (next: TeamRun) => {
        currentRun = next;
        return next;
      },
      get: () => currentRun,
    };

    const step = definition.steps[0];
    if (step?.kind !== "parallel_validate") throw new Error("expected parallel_validate");

    // Tick 1: all 3 families launch concurrently.
    await driveParallelValidation(deps, currentRun, step, validatorRole, project);
    expect(started.map((s) => s.model)).toEqual([
      "gpt-6-luna",
      "claude-haiku-5-5",
      "glm-5.3-flash",
    ]);
    expect(currentRun.status).toBe("running");
    expect(currentRun.parallel).toHaveLength(3);

    // 2 succeed, 1 fails (AT-2).
    observations.set(started[0]?.sessionId as string, {
      state: "finished",
      provider: "opencode",
      report: {
        stance: "support",
        confidence: 0.8,
        evidence: "E1",
        assumptions: "A1",
        summary: "Good",
      },
    });
    observations.set(started[1]?.sessionId as string, {
      state: "finished",
      provider: "opencode",
      report: {
        stance: "caution",
        confidence: 0.6,
        evidence: "E2",
        assumptions: "A2",
        summary: "Caution",
      },
    });
    observations.set(started[2]?.sessionId as string, {
      state: "failed",
      counted: true,
      reason: "timeout",
    });

    await driveParallelValidation(deps, currentRun, step, validatorRole, project);
    expect(currentRun.status).toBe("queued");
    expect(currentRun.reason).toBe("parallel_validation_failed");
    expect(currentRun.parallel?.filter((s) => s.status === "completed")).toHaveLength(2);
    expect(currentRun.parallel?.filter((s) => s.status === "failed")).toHaveLength(1);
    expect(retired).toHaveLength(3);

    // Retry (ready): only the failed GLM slot re-launches; GPT and Claude are NOT duplicated!
    started.length = 0;
    currentRun = { ...currentRun, status: "ready", reason: null };
    await driveParallelValidation(deps, currentRun, step, validatorRole, project);
    expect(started).toHaveLength(1);
    expect(started[0]?.model).toBe("glm-5.3-flash");

    // Now GLM finishes -> aggregates all 3 and advances to step 1 (owner_approval)!
    observations.set(started[0]?.sessionId as string, {
      state: "finished",
      provider: "opencode",
      report: {
        stance: "support",
        confidence: 0.9,
        evidence: "E3",
        assumptions: "A3",
        summary: "Strong",
      },
    });
    await driveParallelValidation(deps, currentRun, step, validatorRole, project);
    expect(currentRun.step).toBe(1);
    expect(currentRun.parallel).toBeNull();
    expect(currentRun.reports).toHaveLength(1);
    expect(currentRun.reports[0]?.stepId).toBe("validate");
    expect(currentRun.reports[0]?.fields.consensus).toBe("mixed");
    expect(JSON.parse(String(currentRun.reports[0]?.fields.disagreements))).toHaveLength(2);
  });

  it("takes only reports of the declared form, from allowed providers, and starts none over meanwhile", async () => {
    const { project } = makeProjectEnv();
    let run = baseRun();
    const started: string[] = [];
    const seen = new Map<string, TeamModelObservation>();
    const excluded: Array<readonly string[]> = [];
    const deps = {
      models: {
        chooseRole: (_role: unknown, opts: { excluded: readonly string[] }) => {
          excluded.push(opts.excluded);
          return {
            target: {
              provider: "opencode" as const,
              model: "x",
              connectionId: null,
              profileId: null,
            },
          };
        },
        startRole: async (req: { sessionId: string }) => {
          started.push(req.sessionId);
          seen.set(req.sessionId, { state: "started" });
        },
        observe: (id: string): TeamModelObservation => seen.get(id) ?? { state: "missing" },
        retire: async () => {},
      },
      availableModels: () => catalog,
      limits: () => [],
      save: (next: TeamRun) => {
        run = next;
        return next;
      },
      get: () => run,
    };
    const step = definition.steps[0];
    if (step?.kind !== "parallel_validate") throw new Error("expected parallel_validate");
    const drive = () =>
      driveParallelValidation(
        deps as unknown as Parameters<typeof driveParallelValidation>[0],
        run,
        step,
        validatorRole,
        project,
      );
    await drive();
    expect(started).toHaveLength(3);
    // Not what the role declares: it is asked again twice, then it has failed.
    for (const starts of [4, 5, 5]) {
      const last = run.parallel?.[0]?.sessionId as string;
      seen.set(last, { state: "finished", provider: "opencode", report: { stance: 4 } });
      await drive();
      expect(started).toHaveLength(starts);
    }
    expect(run.parallel?.[0]).toMatchObject({ status: "failed", error: "invalid_report" });
    // It isn't started again at every look while the others run.
    await drive();
    await drive();
    expect(started).toHaveLength(5);
    expect(excluded.length).toBeGreaterThan(0);
  });
});
