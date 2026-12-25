import {
  FactoryLimits,
  FactoryTuning,
  type ReviewVerdict,
  RoleTemplateFile,
  TeamDefinitionFile,
  TeamRun,
} from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateChecks } from "../src/services/factory/checks";
import type { FactoryPr } from "../src/services/factory/github-port";
import { implementStep, reviewerPrompt } from "../src/services/factory/prompts";
import {
  formatSpecScopeMarkdown,
  formatSpecScopePromptBlock,
} from "../src/services/factory/scope-check";
import { needsTeamPermissions, permissionDetails } from "../src/services/teams/team-permissions";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

const approve: ReviewVerdict = {
  verdict: "approve",
  summary: "Looks good",
  criteria: [{ criterion: "works", met: true }],
  vision: { aligned: true },
  tests: { adequate: true },
  security: { concerns: [] },
  lessons: [],
};

function makePr(files: string[]): FactoryPr {
  return {
    ref: { number: 12, url: "https://github.com/acme/app/pull/12", state: "open" },
    title: "Scoped change",
    body: "Fixes #4\n\n## Test results\n- `pnpm test`: 5 passed",
    headSha: "deadbeef",
    headBranch: "agent-rishi/scoped",
    baseBranch: "main",
    checks: "success",
    failedChecks: [],
    mergeable: "mergeable",
    additions: 10,
    deletions: 2,
    files,
  };
}

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, enable, tick } = factorySteps(() => env);

describe("M2 spec scope & Decision 2", () => {
  it("formats structured scope blocks only when fields are present", () => {
    expect(formatSpecScopeMarkdown(null)).toBe("");
    expect(formatSpecScopePromptBlock(null)).toBe("");

    const block = formatSpecScopePromptBlock({
      kind: "analysis",
      outcome: "implement",
      summary: "Summary",
      details: "Details",
      testPath: null,
      at: "2026-12-13T00:00:00.000Z",
      affectedModules: ["apps/server/src/services/factory"],
      dependencies: [],
      regressionRisks: ["Existing merge queue order"],
      outOfScopeFiles: ["apps/desktop/**"],
    });
    expect(block).toContain("<scope>");
    expect(block).toContain("apps/server/src/services/factory");
    expect(block).toContain("**Dependencies**: none");
    expect(block).toContain("apps/desktop/**");
  });

  it("escalates PR merge checks when out-of-scope or undeclared dependency files change", () => {
    const baseInput = {
      issueTitle: "Scoped feature",
      review: approve,
      approvedHead: "deadbeef",
      reviewer: "codex" as const,
      type: "feature" as const,
      evidence: true,
      testOutput: true,
      audit: null,
      auditConfigured: false,
      ciTimedOut: true,
      limits: FactoryLimits.parse({
        maxConcurrentSessions: 2,
        maxMergesPerDay: 3,
        dailyBudget: { usd: 5 },
        pauseAfterConsecutiveFailures: 2,
        protectedPaths: [],
        allowDeploys: true,
      }),
      tuning: FactoryTuning.parse({}),
      largeChange: null,
      areas: { globs: [], topics: [] },
      base: "main",
      now: new Date().toISOString(),
      investigation: {
        kind: "analysis" as const,
        outcome: "implement" as const,
        summary: "Summary",
        details: "Spec",
        testPath: null,
        at: "2026-12-13T00:00:00.000Z",
        affectedModules: ["apps/server/src/services/factory"],
        dependencies: [],
        outOfScopeFiles: ["apps/desktop/**"],
      },
    };

    const clean = evaluateChecks({
      ...baseInput,
      pr: makePr(["apps/server/src/a.ts", "apps/server/test/a.test.ts"]),
    });
    expect(clean.outcome).toBe("pass");

    const outOfScope = evaluateChecks({
      ...baseInput,
      pr: makePr([
        "apps/server/src/a.ts",
        "apps/server/test/a.test.ts",
        "apps/desktop/src/main.ts",
      ]),
    });
    expect(outOfScope.outcome).toBe("escalate");
    expect(outOfScope.checks.find((c) => c.name === "protected_paths")).toMatchObject({
      state: "fail",
      escalate: true,
    });
    expect(outOfScope.checks.find((c) => c.name === "protected_paths")?.detail).toContain(
      "apps/desktop/src/main.ts",
    );

    const depEdit = evaluateChecks({
      ...baseInput,
      pr: makePr(["apps/server/src/a.ts", "apps/server/test/a.test.ts", "pnpm-lock.yaml"]),
    });
    expect(depEdit.outcome).toBe("escalate");
    expect(depEdit.checks.find((c) => c.name === "protected_paths")?.detail).toContain(
      "pnpm-lock.yaml",
    );
  });

  it("persists structured scope on Investigation and injects it into prompts & dark_factory default gate", async () => {
    env = createFactoryEnv();
    enable("dark_factory");
    env.gh.openIssue({
      projectId: env.project.id,
      title: "Add MCP output hygiene",
      author: "agent-rishi",
      labels: ["enhancement"],
    });
    await tick();
    const [first] = env.factory.data.items(env.project.id);
    if (!first) throw new Error("expected factory item");
    const id = first.id;
    const builder = env.repo.get(item(id).builderSessionId as string);
    const res = await env.factory.submitAnalysis(builder, {
      decision: "implement",
      summary: "Add token hygiene",
      spec: "Trim huge MCP outputs",
      acceptanceCriteria: ["Truncates outputs past limit"],
      affectedModules: ["apps/server/src/mcp"],
      dependencies: [],
      regressionRisks: ["Preserve valid small JSON responses"],
      outOfScopeFiles: ["apps/desktop/**"],
    });
    expect(res.recorded).toBe(true);
    // Dark factory now defaults specApproval ON so features gate unless turned off.
    expect(item(id).specApproval?.state).toBe("pending");
    expect(item(id).investigation?.affectedModules).toEqual(["apps/server/src/mcp"]);
    expect(item(id).investigation?.outOfScopeFiles).toEqual(["apps/desktop/**"]);
    expect(env.gh.comments.at(-1)?.body).toContain("**Out of scope**: `apps/desktop/**`");

    expect(implementStep(item(id))).toContain("<scope>");
    expect(reviewerPrompt(item(id), "# Vision", null, null, false)).toContain("apps/desktop/**");
  });

  it("marks coding team runs for scope/write approval while leaving read-only research un-gated", () => {
    const researchRole = RoleTemplateFile.parse({
      kind: "role_template",
      version: 1,
      id: "researcher",
      name: "Researcher",
      instructions: "Read docs and gather evidence.",
      model: { capability: "reasoning" },
      rights: ["read-repository"],
    });
    expect(needsTeamPermissions([researchRole])).toBe(false);

    const builderRole = RoleTemplateFile.parse({
      kind: "role_template",
      version: 1,
      id: "builder",
      name: "Builder",
      instructions: "Implement approved scope.",
      model: { capability: "code-agent" },
      rights: ["read-repository", "write-code"],
    });
    const codingRun = TeamRun.parse({
      id: "run-1",
      projectId: "p1",
      definition: TeamDefinitionFile.parse({
        kind: "team",
        version: 1,
        id: "build-team",
        name: "Build Team",
        steps: [{ kind: "role", id: "build", role: "builder", inputs: [] }],
      }),
      roles: [builderRole],
      goal: "Build feature",
      context: [],
      step: 0,
      status: "waiting_permission",
      reason: null,
      reports: [],
      loop: { phase: "plan", reviews: 0 },
      active: null,
      gateId: "gate-1",
      approvals: [],
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
    });
    expect(needsTeamPermissions(codingRun.roles)).toBe(true);
    expect(permissionDetails(codingRun)).toContain(
      "Coding task team execution requires Technical Scope & Write Approval",
    );
    // What the role is told is part of what is approved.
    expect(permissionDetails(codingRun)).toContain(builderRole.instructions);
    const long = { ...builderRole, instructions: "x".repeat(5_000) };
    expect(permissionDetails({ ...codingRun, roles: [long] })).toMatch(/x… \(3000 more characters/);
  });
});
