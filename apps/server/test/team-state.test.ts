import type {
  ReportModel,
  RoleTemplateFile,
  Session,
  StepInput,
  TeamDefinitionFile,
  TeamReport,
  TeamRun,
  TeamStep,
} from "@agent-rishi/contracts";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { TeamModelObservation } from "../src/services/teams/planning-models";
import { NO_REPORT } from "../src/services/teams/step-failures";
import { CitationError } from "../src/services/teams/team-evidence";
import {
  acceptTeamReport,
  advanceTeamStep,
  afterAnswer,
  excludedProviders,
  newTeamRun,
  reportFields,
  reportInputs,
  SEVERAL_PROVIDERS,
  teamPrompt,
  teamRole,
  withoutFailures,
  worksFor,
} from "../src/services/teams/team-state";
import { sampleSession } from "./helpers";

const NOW = "2026-11-10T10:00:00.000Z";
const VAULT_A = `vlt_${"a".repeat(32)}`;
const VAULT_B = `vlt_${"b".repeat(32)}`;
const COMMIT = "a".repeat(40);

type ReportField = RoleTemplateFile["report"][number];

const textField = (name = "summary", over: Partial<ReportField> = {}): ReportField => ({
  name,
  type: "string",
  required: true,
  ...over,
});

const evidenceField = (name = "evidence", over: Partial<ReportField> = {}): ReportField => ({
  name,
  type: "evidence",
  required: true,
  ...over,
});

const booleanField = (name: string, over: Partial<ReportField> = {}): ReportField => ({
  name,
  type: "boolean",
  required: true,
  ...over,
});

function role(
  id: string,
  overrides: Partial<
    Pick<RoleTemplateFile, "name" | "instructions" | "rights" | "vaultGrants" | "model" | "report">
  > = {},
): RoleTemplateFile {
  return {
    kind: "role_template",
    version: 1,
    id,
    name: id,
    instructions: `Do ${id} work.`,
    model: { capability: "reasoning" },
    rights: [],
    vaultGrants: [],
    report: [],
    ...overrides,
  };
}

const roleStep = (id: string, roleId: string, inputs: StepInput[] = []): TeamStep => ({
  kind: "role",
  id,
  role: roleId,
  inputs,
});

const reviewStep = (
  over: Partial<Extract<TeamStep, { kind: "review_loop" }>> = {},
): Extract<TeamStep, { kind: "review_loop" }> => ({
  kind: "review_loop",
  id: "review",
  planner: "planner",
  reviewer: "reviewer",
  maxRounds: 2,
  approveField: "approved",
  inputs: [],
  ...over,
});

function definition(
  steps: TeamStep[],
  over: Partial<Pick<TeamDefinitionFile, "id" | "name" | "code" | "context">> = {},
): TeamDefinitionFile {
  return { kind: "team", version: 1, id: "team-1", name: "Test Team", steps, ...over };
}

const report = (
  stepId: string,
  roleId: string,
  fields: TeamReport["fields"],
  over: Partial<TeamReport> = {},
): TeamReport => ({
  id: `${stepId}-${roleId}`,
  projectId: "p1",
  runId: "run-1",
  sessionId: "session-1",
  provider: "claude",
  schemaVersion: 1,
  inputReportIds: [],
  recordedAt: NOW,
  stepId,
  roleId,
  fields,
  ...over,
});

const onlyReport = (run: TeamRun): TeamReport => {
  const report = run.reports.at(-1);
  if (!report) throw new Error("expected the run to have a report");
  return report;
};

const active = (
  over: Partial<NonNullable<TeamRun["active"]>> = {},
): NonNullable<TeamRun["active"]> => ({
  sessionId: "session-1",
  inputReportIds: [],
  counted: false,
  ...over,
});

function run(over: Partial<TeamRun> = {}): TeamRun {
  const roles = over.roles ?? [role("reader", { rights: ["read-repository"] })];
  const steps = over.definition ?? definition([roleStep("work", roles[0]?.id ?? "reader")]);
  return {
    id: "run-1",
    projectId: "p1",
    definition: steps,
    roles,
    goal: "Goal",
    context: [],
    step: 0,
    status: "ready",
    reason: null,
    reports: [],
    loop: { phase: "plan", reviews: 0 },
    active: null,
    gateId: null,
    approvals: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

const model = (over: Partial<ReportModel> = {}): ReportModel => ({
  source: "sign-in:claude",
  asked: "claude-opus",
  answered: ["claude-opus"],
  proof: "cli",
  ...over,
});

describe("team run state helpers", () => {
  it("creates ready runs without gates and gates runs needing permission", () => {
    const def = definition([roleStep("work", "reader")]);
    const ready = newTeamRun(
      "p1",
      "Goal",
      { definition: def, roles: [role("reader", { rights: ["read-repository"] })] },
      [],
    );
    expect(ready).toMatchObject({
      projectId: "p1",
      goal: "Goal",
      step: 0,
      status: "ready",
      reason: null,
      reports: [],
      approvals: [],
      loop: { phase: "plan", reviews: 0 },
      active: null,
      gateId: null,
      createdAt: ready.updatedAt,
    });
    expect(ready.id).not.toBe("");
    expect(Number.isNaN(Date.parse(ready.createdAt))).toBe(false);
    expect("unlistedModels" in ready).toBe(false);

    const gatedByRights = newTeamRun(
      "p1",
      "Goal",
      { definition: def, roles: [role("writer", { rights: ["write-code"] })] },
      [],
    );
    expect(gatedByRights.status).toBe("awaiting_approval");
    expect(gatedByRights.gateId).toEqual(expect.any(String));
    expect(gatedByRights.gateId).not.toBe("");

    const gatedByVault = newTeamRun(
      "p1",
      "Goal",
      { definition: def, roles: [role("reader", { vaultGrants: [VAULT_A] })] },
      [],
    );
    expect(gatedByVault.status).toBe("awaiting_approval");
    expect(gatedByVault.gateId).toEqual(expect.any(String));

    const gatedByModels = newTeamRun("p1", "Goal", { definition: def, roles: [role("reader")] }, [
      "Reader runs on a model outside your list",
    ]);
    expect(gatedByModels.status).toBe("awaiting_approval");
    expect(gatedByModels.gateId).toEqual(expect.any(String));
    expect(gatedByModels.unlistedModels).toEqual(["Reader runs on a model outside your list"]);
  });

  it("resolves the role of the current step, including the review-loop phase", () => {
    const planner = role("planner");
    const reviewer = role("reviewer");
    const review = reviewStep();
    const planPhase = run({
      roles: [planner, reviewer],
      definition: definition([review]),
      loop: { phase: "plan", reviews: 0 },
    });
    expect(teamRole(planPhase, review)).toEqual(planner);
    expect(teamRole({ ...planPhase, loop: { phase: "review", reviews: 0 } }, review)).toEqual(
      reviewer,
    );
    expect(teamRole(planPhase, roleStep("work", "planner"))).toEqual(planner);
    expect(
      teamRole(planPhase, {
        kind: "parallel_validate",
        id: "check",
        role: "planner",
        families: ["gpt", "claude"],
        inputs: [],
      }),
    ).toEqual(planner);
    expect(
      teamRole(planPhase, { kind: "owner_approval", id: "gate", title: "Go" }),
    ).toBeUndefined();
    expect(teamRole(planPhase, roleStep("work", "missing"))).toBeUndefined();
    expect(teamRole(planPhase, undefined)).toBeUndefined();
  });

  it("removes step failures without mutating the run", () => {
    const before = run({
      stepFailures: { count: 1, problem: "bad", answer: '{"summary":1}' },
    });
    const clean = withoutFailures(before);
    expect("stepFailures" in clean).toBe(false);
    expect(before.stepFailures).toEqual({
      count: 1,
      problem: "bad",
      answer: '{"summary":1}',
    });
    expect(clean.reports).toBe(before.reports);
    expect(clean.definition).toBe(before.definition);
  });

  it("builds strict report schemas for every field type", () => {
    const schema = reportFields(
      role("checker", {
        report: [
          textField("title"),
          textField("note", { required: false, maxChars: 5 }),
          { name: "score", type: "number", required: false },
          booleanField("ok"),
          evidenceField("evidence", { required: false }),
        ],
      }),
    );
    const evidence = [{ claim: "claim", ref: "src/a.ts:1" }];
    expect(schema.parse({ title: "ok", ok: true })).toEqual({ title: "ok", ok: true });
    expect(schema.parse({ title: "ok", ok: true, note: "brief", score: 1.5, evidence })).toEqual({
      title: "ok",
      ok: true,
      note: "brief",
      score: 1.5,
      evidence,
    });

    expect(() => schema.parse({ title: "ok" })).toThrow();
    expect(() => schema.parse({ title: "ok", ok: true, extra: "no" })).toThrow();
    expect(() => schema.parse({ title: "ok", ok: true, note: "longer" })).toThrow();
    expect(() => schema.parse({ title: "ok", ok: true, note: "toolong" })).toThrow();
    expect(() => schema.parse({ title: "ok", ok: true, score: Number.NaN })).toThrow();
    expect(() =>
      schema.parse({ title: "ok", ok: true, score: Number.POSITIVE_INFINITY }),
    ).toThrow();
    expect(() => schema.parse({ title: "ok", ok: "yes" })).toThrow();
    expect(() =>
      schema.parse({
        title: "ok",
        ok: true,
        evidence: Array.from({ length: 101 }, (_, i) => ({
          claim: `claim ${i}`,
          ref: `src/a.ts:${i + 1}`,
        })),
      }),
    ).toThrow();
  });

  it("writes role rules, inputs, background, and rejected-answer feedback into the prompt", () => {
    const worker = role("worker", {
      instructions: "Make the change.",
      rights: ["write-code"],
      report: [textField("summary", { maxChars: 20 })],
    });
    const work = roleStep("work", "worker");
    const current = run({
      roles: [worker],
      definition: definition([work]),
      goal: "Fix the bug",
      context: ["src/a.ts"],
      code: { commit: COMMIT, uncommitted: 2 },
    });
    const prior = report("plan", "planner", { summary: "Plan" });
    const prompt = teamPrompt(
      current,
      work,
      worker,
      [prior],
      [{ path: "docs/plan.md", text: "background text" }],
      { count: 1, problem: "Not a report", answer: '{"summary":"previous"}' },
    );
    expect(prompt).toContain('You are the worker role on the "Test Team" team.');
    expect(prompt).toContain("Make the change.");
    expect(prompt).toContain(
      "Use team_read_file and team_write_file to edit your assigned worktree. Native file tools and shell writes are disabled.",
    );
    expect(prompt).toContain(
      '"summary" may have at most 20 characters. A longer one isn\'t accepted.',
    );
    expect(prompt).toContain(`You work in a checkout of commit ${COMMIT}`);
    expect(prompt).toContain('The "background" files are the project\'s own');
    expect(prompt).toContain("An earlier answer to this step was not accepted: Not a report");
    expect(prompt).toContain('Correct that answer ("earlierAnswer" below)');
    expect(prompt).toContain('"goal":"Fix the bug"');
    expect(prompt).toContain('"context":["src/a.ts"]');
    expect(prompt).toContain('"earlierAnswer":{"summary":"previous"}');

    const readOnly = teamPrompt(current, work, role("reader", { rights: ["read-repository"] }), []);
    expect(readOnly).toContain("Read repository files from this read-only session.");
    expect(readOnly).not.toContain("An earlier answer to this step");
    expect(readOnly).not.toContain("earlierAnswer");

    const noAnswer = teamPrompt(current, work, worker, [], [], { count: 1, problem: "Bad" });
    expect(noAnswer).toContain("An earlier answer to this step was not accepted: Bad");
    expect(noAnswer).not.toContain("Correct that answer");

    const citing = role("checker", {
      rights: ["read-repository", "use-web"],
      report: [
        evidenceField("evidence", {
          minOpened: 1,
          web: { min: 1, hosts: ["example.com"] },
        }),
      ],
    });
    const citingPrompt = teamPrompt(current, work, citing, []);
    expect(citingPrompt).toContain('Cite in "evidence"');
    expect(citingPrompt).toContain(
      '"evidence" needs at least 1 places you opened, at least 1 web pages you opened, one each from example.com.',
    );
  });
});

describe("team report inputs and provider exclusions", () => {
  it("selects latest reports, projects requested fields, and expands review-loop steps", () => {
    const planStep = roleStep("plan", "planner");
    const review = reviewStep({
      id: "review",
      planner: "planner",
      reviewer: "reviewer",
      approveField: "approved",
      maxRounds: 2,
      inputs: ["plan"],
    });
    const finalStep = roleStep("final", "writer", ["review"]);
    const def = definition([planStep, review, finalStep]);
    const firstPlan = report("plan", "planner", { summary: "first", score: 1 });
    const latestPlan = report(
      "plan",
      "planner",
      { summary: "second", score: 2 },
      { id: "second-plan" },
    );
    const firstPlannerReview = report(
      "review",
      "planner",
      { plan: "draft", approved: false },
      { id: "p1" },
    );
    const latestPlannerReview = report(
      "review",
      "planner",
      { plan: "final", approved: false },
      { id: "p2" },
    );
    const reviewerReport = report(
      "review",
      "reviewer",
      { notes: "looks good", approved: true },
      { id: "r1" },
    );
    const current = run({
      definition: def,
      reports: [firstPlan, latestPlan, firstPlannerReview, latestPlannerReview, reviewerReport],
    });

    expect(reportInputs(current, planStep)).toEqual([]);
    expect(reportInputs(current, { kind: "owner_approval", id: "gate", title: "Go" })).toEqual([]);
    expect(reportInputs(current, roleStep("final", "writer", ["plan"]))).toEqual([latestPlan]);

    const projected = roleStep("final", "writer", [{ step: "plan", fields: ["summary"] }]);
    expect(reportInputs(current, projected)).toEqual([
      { ...latestPlan, fields: { summary: "second" } },
    ]);
    const projectedNothing = roleStep("final", "writer", [{ step: "plan", fields: ["missing"] }]);
    expect(reportInputs(current, projectedNothing)).toEqual([]);

    expect(reportInputs(current, finalStep)).toEqual([latestPlannerReview, reviewerReport]);

    const projectedReview = roleStep("final", "writer", [{ step: "review", fields: ["approved"] }]);
    expect(reportInputs(current, projectedReview)).toEqual([
      { ...latestPlannerReview, fields: { approved: false } },
      { ...reviewerReport, fields: { approved: true } },
    ]);

    const onReview = { ...current, step: 1, loop: { phase: "review" as const, reviews: 0 } };
    expect(reportInputs(onReview, review)).toEqual([
      latestPlan,
      latestPlannerReview,
      reviewerReport,
    ]);
  });

  it("excludes another provider's latest report and splits multi-family providers", () => {
    const reviewer = role("reviewer", {
      model: {
        capability: "reasoning",
        preference: { kind: "different-provider", from: "planner" },
      },
    });
    const plain = role("plain", {
      model: { capability: "reasoning", preference: { kind: "cheaper" } },
    });
    const review = reviewStep({ planner: "planner", reviewer: "reviewer" });
    const plannerReport = (provider: string, fields: TeamReport["fields"] = {}) =>
      report("review", "planner", fields, { provider });
    const planRun = (
      reports: TeamReport[],
      loop: TeamRun["loop"] = { phase: "plan", reviews: 0 },
    ) =>
      run({
        roles: [reviewer, plain],
        definition: definition([review]),
        reports,
        loop,
      });

    expect(excludedProviders(planRun([]), review, reviewer)).toEqual([]);
    expect(
      excludedProviders(
        planRun([plannerReport("claude"), plannerReport("codex", { id: "newer" })]),
        review,
        reviewer,
      ),
    ).toEqual(["codex"]);
    expect(excludedProviders(planRun([plannerReport("claude")]), review, plain)).toEqual([]);
    expect(
      excludedProviders(
        planRun([plannerReport("claude")], { phase: "review", reviews: 0 }),
        review,
        plain,
      ),
    ).toEqual(["claude"]);
    expect(
      excludedProviders(
        planRun([plannerReport(SEVERAL_PROVIDERS, { providers: "claude,codex,,gemini" })], {
          phase: "plan",
          reviews: 0,
        }),
        review,
        reviewer,
      ),
    ).toEqual(["claude", "codex", "gemini"]);
    expect(
      excludedProviders(
        planRun([plannerReport(SEVERAL_PROVIDERS, { providers: "claude,codex," })], {
          phase: "review",
          reviews: 0,
        }),
        review,
        reviewer,
      ),
    ).toEqual(["claude", "codex", "claude", "codex"]);
  });
});

describe("accepting and retrying team reports", () => {
  const worker = role("worker", {
    rights: ["read-repository"],
    report: [textField("summary")],
  });
  const work = roleStep("work", "worker");
  const oneStep = definition([work]);

  const activeRun = (over: Partial<TeamRun> = {}): TeamRun => {
    const roles = over.roles ?? [worker];
    return run({
      roles,
      definition: over.definition ?? oneStep,
      active: active(),
      ...over,
    });
  };

  const finished = (
    over: Partial<Extract<TeamModelObservation, { state: "finished" }>> = {},
  ): Extract<TeamModelObservation, { state: "finished" }> => ({
    state: "finished",
    provider: "claude",
    report: { summary: "Done" },
    ...over,
  });

  it("rejects reports without an active eligible session or excluded providers", () => {
    expect(() =>
      acceptTeamReport(run({ roles: [worker], definition: oneStep }), work, worker, "claude", {
        summary: "Done",
      }),
    ).toThrow("Report does not belong to an eligible session for this step");

    const reviewer = role("reviewer", {
      model: {
        capability: "reasoning",
        preference: { kind: "different-provider", from: "planner" },
      },
    });
    const review = reviewStep({ planner: "planner", reviewer: "reviewer" });
    const excludedRun = run({
      roles: [role("planner"), reviewer],
      definition: definition([review]),
      active: active(),
      reports: [report("review", "planner", { approved: false }, { provider: "claude" })],
    });
    expect(() =>
      acceptTeamReport(excludedRun, review, reviewer, "claude", { approved: false }),
    ).toThrow("Report does not belong to an eligible session for this step");
  });

  it("records the active session, model, context, and input reports, then advances", () => {
    const exactRole = role("worker", {
      rights: ["read-repository"],
      report: [textField("summary")],
      model: {
        capability: "reasoning",
        exact: { source: "sign-in:claude", model: "claude-opus" },
      },
    });
    const twoSteps = definition([work, roleStep("next", "worker")]);
    const before = run({
      roles: [exactRole],
      definition: twoSteps,
      active: active({
        sessionId: "session-9",
        inputReportIds: ["plan-report"],
        counted: true,
        context: { tokens: 1200, window: 200_000 },
      }),
      gateId: "gate-prev",
      reason: "old",
      stepFailures: { count: 2, problem: "bad", answer: '{"summary":1}' },
      permissionApproval: { gateId: "gate-1", approvedAt: NOW },
    });
    const accepted = acceptTeamReport(
      before,
      work,
      exactRole,
      "claude",
      { summary: "Finished" },
      model({ source: "connection:Key", asked: "something-else" }),
      "reading",
    );
    expect(before.reports).toEqual([]);
    expect(accepted).toMatchObject({
      step: 1,
      status: "ready",
      reason: null,
      active: null,
      gateId: null,
      loop: { phase: "plan", reviews: 0 },
    });
    expect("stepFailures" in accepted).toBe(false);
    expect(accepted.reports).toHaveLength(1);
    const added = onlyReport(accepted);
    expect(added).toMatchObject({
      projectId: "p1",
      runId: "run-1",
      stepId: "work",
      roleId: "worker",
      sessionId: "session-9",
      provider: "claude",
      model: {
        source: "connection:Key",
        asked: "claude-opus",
        answered: ["claude-opus"],
        proof: "cli",
      },
      context: { tokens: 1200, window: 200_000, compacted: "reading" },
      schemaVersion: 1,
      inputReportIds: ["plan-report"],
      fields: { summary: "Finished" },
    });
    expect(added.id).not.toBe("");
    expect(Number.isNaN(Date.parse(added.recordedAt))).toBe(false);

    const plain = role("worker", { report: [textField("summary")] });
    const simpleRun = run({
      roles: [plain],
      definition: oneStep,
      active: active({ context: { tokens: 10, window: null } }),
    });
    const modelKept = acceptTeamReport(
      simpleRun,
      work,
      plain,
      "codex",
      { summary: "Done" },
      model({ source: "connection:Other", asked: "gpt-5", answered: [], proof: "asked" }),
      "input",
    );
    expect(modelKept.status).toBe("completed");
    expect(modelKept.reports[0]).toMatchObject({
      model: { source: "connection:Other", asked: "gpt-5", answered: [], proof: "asked" },
      fields: { summary: "Done" },
    });
    expect(modelKept.reports[0]).not.toHaveProperty("context");
    expect(modelKept.reports[0]).not.toHaveProperty("model.askedOverride");

    const noModel = acceptTeamReport(simpleRun, work, plain, "codex", { summary: "Again" });
    expect(noModel.reports[0]).not.toHaveProperty("model");
    expect(noModel.reports[0]).toHaveProperty("context", {
      compacted: "unknown",
      tokens: 10,
      window: null,
    });
  });

  it("removes copied marks and checks citations against what the session opened", () => {
    const checker = role("checker", {
      rights: ["read-repository"],
      report: [evidenceField("evidence", { minOpened: 1 })],
    });
    const check = roleStep("check", "checker");
    const def = definition([check]);
    const before = run({
      roles: [checker],
      definition: def,
      active: active(),
    });
    const look = (ref: string) =>
      ref === "src/a.ts:1" ? ("opened" as const) : ("not_found" as const);
    const accepted = acceptTeamReport(
      before,
      check,
      checker,
      "claude",
      { evidence: [{ claim: "a thing", ref: "src/a.ts:1", mark: "not_opened" }] },
      undefined,
      undefined,
      look,
    );
    expect(onlyReport(accepted).fields.evidence).toEqual([
      { claim: "a thing", ref: "src/a.ts:1", mark: "opened" },
    ]);
    expect(() =>
      acceptTeamReport(
        before,
        check,
        checker,
        "claude",
        { evidence: [{ claim: "missing", ref: "src/missing.ts:1" }] },
        undefined,
        undefined,
        look,
      ),
    ).toThrow(CitationError);
    expect(() =>
      acceptTeamReport(before, check, checker, "claude", {
        evidence: [{ claim: "unopened", ref: "src/a.ts:1" }],
      }),
    ).toThrow(CitationError);
  });

  it("moves through review-loop phases, approval, and round limits", () => {
    const planner = role("planner", { report: [textField("plan")] });
    const reviewer = role("reviewer", {
      report: [booleanField("approved"), textField("notes")],
    });
    const review = reviewStep({
      planner: "planner",
      reviewer: "reviewer",
      approveField: "approved",
      maxRounds: 2,
    });
    const def = definition([review]);
    const base = (over: Partial<TeamRun> = {}) =>
      run({ roles: [planner, reviewer], definition: def, active: active(), ...over });

    const planned = acceptTeamReport(base(), review, planner, "claude", { plan: "first" });
    expect(planned).toMatchObject({
      step: 0,
      status: "ready",
      reason: null,
      active: null,
      loop: { phase: "review", reviews: 0 },
    });

    const rejected = acceptTeamReport(
      base({ loop: { phase: "review", reviews: 1 } }),
      review,
      reviewer,
      "claude",
      { approved: false, notes: "fix it" },
    );
    expect(rejected).toMatchObject({
      step: 0,
      status: "ready",
      reason: null,
      loop: { phase: "plan", reviews: 1 },
    });

    const approved = acceptTeamReport(
      base({ loop: { phase: "review", reviews: 2 } }),
      review,
      reviewer,
      "claude",
      { approved: true, notes: "ok" },
    );
    expect(approved).toMatchObject({
      step: 1,
      status: "completed",
      reason: null,
      active: null,
      loop: { phase: "plan", reviews: 0 },
    });

    const limited = acceptTeamReport(
      base({ loop: { phase: "review", reviews: 2 } }),
      review,
      reviewer,
      "claude",
      { approved: false, notes: "still broken" },
    );
    expect(limited).toMatchObject({
      step: 0,
      status: "queued",
      reason: "review_limit",
      active: null,
      loop: { phase: "plan", reviews: 2 },
    });
  });

  it("retries invalid or uncited reports only for read-only roles", () => {
    const refused = vi.fn();
    const first = afterAnswer(
      activeRun(),
      work,
      worker,
      finished({ report: { summary: 42 } }),
      refused,
    );
    expect(refused).toHaveBeenCalledTimes(1);
    expect(refused.mock.calls[0]?.[0]).toBeInstanceOf(z.ZodError);
    expect(first).toMatchObject({
      status: "ready",
      reason: null,
      active: null,
      step: 0,
      stepFailures: { count: 1, answer: '{"summary":42}' },
    });
    expect(first.stepFailures?.problem).toContain("summary");

    const second = afterAnswer(
      { ...first, active: active() },
      work,
      worker,
      finished({ report: { summary: true } }),
      refused,
    );
    expect(second).toMatchObject({
      status: "ready",
      reason: null,
      stepFailures: { count: 2, answer: '{"summary":true}' },
    });
    const third = afterAnswer(
      { ...second, active: active() },
      work,
      worker,
      finished({ report: { summary: 99 } }),
      refused,
    );
    expect(refused).toHaveBeenCalledTimes(3);
    expect(third).toMatchObject({
      status: "queued",
      reason: "invalid_report",
      active: null,
      step: 0,
    });
    expect("stepFailures" in third).toBe(false);

    const writer = role("worker", { rights: ["write-code"], report: [textField("summary")] });
    const writerQueued = afterAnswer(
      activeRun({ roles: [writer], stepFailures: { count: 1, problem: "old" } }),
      work,
      writer,
      finished({ report: { summary: 42 } }),
      vi.fn(),
    );
    expect(writerQueued).toMatchObject({
      status: "queued",
      reason: "invalid_report",
      active: null,
      step: 0,
    });
    expect("stepFailures" in writerQueued).toBe(false);

    const webReader = role("worker", {
      rights: ["read-repository", "use-web"],
      report: [textField("summary")],
    });
    const webRetry = afterAnswer(
      activeRun({ roles: [webReader] }),
      work,
      webReader,
      finished({ report: { summary: 42 } }),
      vi.fn(),
    );
    expect(webRetry).toMatchObject({
      status: "ready",
      reason: null,
      stepFailures: { count: 1, answer: '{"summary":42}' },
    });
  });

  it("asks again with the citation problem or waits when a writer cannot retry", () => {
    const checker = role("checker", {
      rights: ["read-repository"],
      report: [evidenceField("evidence", { minOpened: 1 })],
    });
    const check = roleStep("check", "checker");
    const def = definition([check]);
    const before = run({ roles: [checker], definition: def, active: active() });
    const refused = vi.fn();
    const failed = afterAnswer(
      before,
      check,
      checker,
      finished({
        report: { evidence: [{ claim: "claim", ref: "src/a.ts:1" }] },
        look: () => "not_opened",
      }),
      refused,
    );
    expect(refused).toHaveBeenCalledTimes(1);
    expect(refused.mock.calls[0]?.[0]).toBeInstanceOf(CitationError);
    const problem =
      "You opened 0 of the places evidence cites, and 1 are needed. Cited but not opened: src/a.ts:1.";
    expect(failed).toMatchObject({
      status: "ready",
      reason: null,
      active: null,
      step: 0,
      stepFailures: {
        count: 1,
        problem,
        answer: '{"evidence":[{"claim":"claim","ref":"src/a.ts:1"}]}',
      },
    });

    const writingChecker = role("checker", {
      rights: ["write-code"],
      report: [evidenceField("evidence", { minOpened: 1 })],
    });
    const writerRun = run({ roles: [writingChecker], definition: def, active: active() });
    const queued = afterAnswer(
      writerRun,
      check,
      writingChecker,
      finished({
        report: { evidence: [{ claim: "claim", ref: "src/a.ts:1" }] },
        look: () => "not_opened",
      }),
      vi.fn(),
    );
    expect(queued).toMatchObject({
      status: "queued",
      reason: "evidence_not_opened",
      active: null,
      step: 0,
    });
    expect("stepFailures" in queued).toBe(false);
  });

  it("classifies failed, missing, wrong-model, and compacted answers", () => {
    const refused = vi.fn();
    const retried = afterAnswer(
      activeRun(),
      work,
      worker,
      { state: "failed", counted: true, reason: "invalid_planning_report" },
      refused,
    );
    expect(refused).not.toHaveBeenCalled();
    expect(retried).toMatchObject({
      status: "ready",
      reason: null,
      active: null,
      stepFailures: { count: 1, problem: NO_REPORT },
    });
    expect(retried.stepFailures).not.toHaveProperty("answer");

    const exhausted = afterAnswer(
      activeRun({ stepFailures: { count: 2, problem: "old" } }),
      work,
      worker,
      { state: "failed", counted: true, reason: "invalid_planning_report" },
      vi.fn(),
    );
    expect(exhausted).toMatchObject({
      status: "queued",
      reason: "invalid_report",
      active: null,
    });
    expect("stepFailures" in exhausted).toBe(false);

    const flagIgnored = afterAnswer(
      activeRun(),
      work,
      worker,
      {
        state: "failed",
        counted: false,
        reason: "invalid_planning_report",
        tryOtherModel: true,
      },
      vi.fn(),
    );
    expect(flagIgnored).toMatchObject({
      status: "ready",
      stepFailures: { count: 1, problem: NO_REPORT },
    });

    const otherModel = afterAnswer(
      activeRun({ stepFailures: { count: 1, problem: "old" } }),
      work,
      worker,
      {
        state: "failed",
        counted: true,
        reason: "team_vault_grant_needed",
        tryOtherModel: true,
      },
      vi.fn(),
    );
    expect(otherModel).toMatchObject({
      status: "ready",
      reason: "team_vault_grant_needed",
      active: null,
      step: 0,
      stepFailures: { count: 1, problem: "old" },
    });

    const failed = afterAnswer(
      activeRun({ stepFailures: { count: 1, problem: "old" } }),
      work,
      worker,
      { state: "failed", counted: true, reason: "planning_session_interrupted" },
      vi.fn(),
    );
    expect(failed).toMatchObject({
      status: "queued",
      reason: "planning_session_interrupted",
      active: null,
      step: 0,
    });
    expect("stepFailures" in failed).toBe(false);

    const missing = afterAnswer(
      activeRun({ stepFailures: { count: 1, problem: "old" } }),
      work,
      worker,
      { state: "missing" },
      vi.fn(),
    );
    expect(missing).toMatchObject({
      status: "queued",
      reason: "invalid_report",
      active: null,
      step: 0,
    });
    expect("stepFailures" in missing).toBe(false);

    const compacted = afterAnswer(
      activeRun(),
      work,
      worker,
      finished({ compacted: "input" }),
      vi.fn(),
    );
    expect(compacted).toMatchObject({
      status: "queued",
      reason: "input_lost",
      active: null,
      step: 0,
    });
    const failedCompacted = afterAnswer(
      activeRun(),
      work,
      worker,
      {
        state: "failed",
        counted: true,
        reason: "planning_session_interrupted",
        compacted: "input",
      },
      vi.fn(),
    );
    expect(failedCompacted).toMatchObject({
      status: "queued",
      reason: "input_lost",
      active: null,
    });
  });

  it("decrements review rounds only for unusable review-phase answers", () => {
    const planner = role("planner", { report: [textField("plan")] });
    const reviewer = role("reviewer", {
      model: {
        capability: "reasoning",
        exact: { source: "sign-in:claude", model: "claude-opus", proof: "cli" },
      },
      report: [booleanField("approved")],
    });
    const review = reviewStep({
      planner: "planner",
      reviewer: "reviewer",
      approveField: "approved",
      maxRounds: 3,
    });
    const def = definition([review]);
    const base = (loop: TeamRun["loop"]) => ({
      roles: [planner, reviewer],
      definition: def,
      active: active(),
      loop,
      stepFailures: { count: 1, problem: "old" },
    });
    const wrong = finished({
      report: { approved: false },
      model: model({ answered: ["claude-sonnet"], proof: "cli" }),
    });
    const refused = vi.fn();

    const reduced = afterAnswer(
      run(base({ phase: "review", reviews: 2 })),
      review,
      reviewer,
      wrong,
      refused,
    );
    expect(refused).not.toHaveBeenCalled();
    expect(reduced).toMatchObject({
      status: "queued",
      reason: "other_model_answered:claude-opus:claude-sonnet",
      active: null,
      step: 0,
      loop: { phase: "review", reviews: 1 },
    });
    expect("stepFailures" in reduced).toBe(false);

    const floor = afterAnswer(
      run(base({ phase: "review", reviews: 0 })),
      review,
      reviewer,
      wrong,
      vi.fn(),
    );
    expect(floor.loop).toEqual({ phase: "review", reviews: 0 });

    const planPhase = afterAnswer(
      run(base({ phase: "plan", reviews: 2 })),
      review,
      reviewer,
      wrong,
      vi.fn(),
    );
    expect(planPhase.loop).toEqual({ phase: "plan", reviews: 2 });

    const unproven = afterAnswer(
      run(base({ phase: "review", reviews: 2 })),
      review,
      reviewer,
      finished({
        report: { approved: false },
        model: model({ answered: ["claude-opus"], proof: "asked" }),
      }),
      vi.fn(),
    );
    expect(unproven.reason).toBe("model_not_proven:claude-opus");
    expect(unproven.loop).toEqual({ phase: "review", reviews: 1 });
  });

  it("enforces review limits after answers that do not advance the step", () => {
    const planner = role("planner", { report: [textField("plan")] });
    const reviewer = role("reviewer", {
      report: [booleanField("approved")],
    });
    const review = reviewStep({
      planner: "planner",
      reviewer: "reviewer",
      approveField: "approved",
      maxRounds: 2,
    });
    const def = definition([review]);
    const base = (loop: TeamRun["loop"]) =>
      run({ roles: [planner, reviewer], definition: def, active: active(), loop });

    const failed = afterAnswer(
      run({ ...base({ phase: "review", reviews: 2 }), active: active() }),
      review,
      reviewer,
      { state: "failed", counted: true, reason: "planning_session_interrupted" },
      vi.fn(),
    );
    expect(failed).toMatchObject({
      status: "queued",
      reason: "review_limit",
      active: null,
      step: 0,
      loop: { phase: "plan", reviews: 2 },
    });

    const below = afterAnswer(
      base({ phase: "review", reviews: 1 }),
      review,
      reviewer,
      { state: "failed", counted: true, reason: "planning_session_interrupted" },
      vi.fn(),
    );
    expect(below).toMatchObject({
      status: "queued",
      reason: "planning_session_interrupted",
      step: 0,
      loop: { phase: "review", reviews: 1 },
    });

    const acceptedPlan = afterAnswer(
      base({ phase: "plan", reviews: 2 }),
      review,
      planner,
      finished({ report: { plan: "last plan" } }),
      vi.fn(),
    );
    expect(acceptedPlan).toMatchObject({
      status: "queued",
      reason: "review_limit",
      step: 0,
      loop: { phase: "plan", reviews: 2 },
    });

    const advanced = afterAnswer(
      base({ phase: "review", reviews: 2 }),
      review,
      reviewer,
      finished({ report: { approved: true } }),
      vi.fn(),
    );
    expect(advanced).toMatchObject({
      step: 1,
      status: "completed",
      reason: null,
      loop: { phase: "plan", reviews: 0 },
    });
  });
});

describe("team session ownership and step advancement", () => {
  it("matches a session to the active or running-parallel role with exact rights", () => {
    const reader = role("reader", { rights: ["read-repository"] });
    const def = definition([roleStep("work", "reader")]);
    const approval = { gateId: "gate-1", approvedAt: NOW };
    const baseRun = run({
      roles: [reader],
      definition: def,
      active: active(),
      permissionApproval: approval,
    });
    const session = (over: Partial<Session> = {}): Session => ({
      ...sampleSession,
      id: "session-1",
      projectId: "p1",
      team: {
        teamId: "team-1",
        runId: "run-1",
        roleId: "reader",
        permissions: { rights: ["read-repository"], vaultItemIds: [] },
      },
      ...over,
    });

    expect(worksFor(baseRun, session())).toBe(true);
    expect(worksFor(undefined, session())).toBe(false);
    expect(worksFor(run({ ...baseRun, active: null }), session())).toBe(false);
    expect(worksFor(run({ ...baseRun, permissionApproval: undefined }), session())).toBe(false);
    expect(worksFor(baseRun, session({ projectId: "p2" }))).toBe(false);
    expect(
      worksFor(
        baseRun,
        session({
          team: { teamId: "team-2", runId: "run-1", roleId: "reader" },
        }),
      ),
    ).toBe(false);
    expect(
      worksFor(
        baseRun,
        session({
          team: {
            teamId: "team-1",
            runId: "run-1",
            roleId: "writer",
            permissions: { rights: ["read-repository"], vaultItemIds: [] },
          },
        }),
      ),
    ).toBe(false);
    expect(worksFor(baseRun, session({ team: null }))).toBe(false);

    const slot = (
      over: Partial<NonNullable<TeamRun["parallel"]>[number]> = {},
    ): NonNullable<TeamRun["parallel"]>[number] => ({
      family: "gpt",
      model: null,
      provider: null,
      sessionId: "session-1",
      status: "running",
      report: null,
      error: null,
      counted: false,
      ...over,
    });
    const parallelRun = run({
      ...baseRun,
      active: null,
      parallel: [slot()],
    });
    expect(worksFor(parallelRun, session())).toBe(true);
    expect(
      worksFor(run({ ...parallelRun, parallel: [slot({ status: "completed" })] }), session()),
    ).toBe(false);
    expect(
      worksFor(run({ ...parallelRun, parallel: [slot({ sessionId: "other" })] }), session()),
    ).toBe(false);

    const mismatchedRights = run({
      roles: [role("reader", { rights: ["read-repository", "write-code"] })],
      definition: def,
      active: active(),
      permissionApproval: approval,
    });
    expect(worksFor(mismatchedRights, session())).toBe(false);
    const reordered = run({
      roles: [role("reader", { rights: ["read-repository", "use-web"] })],
      definition: def,
      active: active(),
      permissionApproval: approval,
    });
    expect(
      worksFor(
        reordered,
        session({
          team: {
            teamId: "team-1",
            runId: "run-1",
            roleId: "reader",
            permissions: { rights: ["use-web", "read-repository"], vaultItemIds: [] },
          },
        }),
      ),
    ).toBe(false);
    expect(
      worksFor(
        reordered,
        session({
          team: {
            teamId: "team-1",
            runId: "run-1",
            roleId: "reader",
            permissions: {
              rights: ["read-repository", "use-web"],
              vaultItemIds: [],
            },
          },
        }),
      ),
    ).toBe(true);

    const keyed = run({
      roles: [role("reader", { rights: ["read-repository"], vaultGrants: [VAULT_A, VAULT_B] })],
      definition: def,
      active: active(),
      permissionApproval: approval,
    });
    expect(
      worksFor(
        keyed,
        session({
          team: {
            teamId: "team-1",
            runId: "run-1",
            roleId: "reader",
            permissions: {
              rights: ["read-repository"],
              vaultItemIds: [VAULT_B, VAULT_A],
            },
          },
        }),
      ),
    ).toBe(false);
    expect(
      worksFor(
        keyed,
        session({
          team: {
            teamId: "team-1",
            runId: "run-1",
            roleId: "reader",
            permissions: {
              rights: ["read-repository"],
              vaultItemIds: [VAULT_A, VAULT_B],
            },
          },
        }),
      ),
    ).toBe(true);
  });

  it("tracks the current role across the review-loop phase", () => {
    const planner = role("planner");
    const reviewer = role("reviewer");
    const review = reviewStep({
      planner: "planner",
      reviewer: "reviewer",
      approveField: "approved",
      maxRounds: 2,
    });
    const def = definition([review]);
    const approval = { gateId: "gate-1", approvedAt: NOW };
    const base = run({
      roles: [planner, reviewer],
      definition: def,
      active: active(),
      permissionApproval: approval,
      loop: { phase: "review", reviews: 0 },
    });
    const session = (roleId: string): Session => ({
      ...sampleSession,
      id: "session-1",
      projectId: "p1",
      team: {
        teamId: "team-1",
        runId: "run-1",
        roleId,
        permissions: { rights: [], vaultItemIds: [] },
      },
    });
    expect(worksFor(base, session("reviewer"))).toBe(true);
    expect(worksFor(base, session("planner"))).toBe(false);
    expect(worksFor({ ...base, loop: { phase: "plan", reviews: 0 } }, session("planner"))).toBe(
      true,
    );
    expect(worksFor({ ...base, loop: { phase: "plan", reviews: 0 } }, session("reviewer"))).toBe(
      false,
    );
  });

  it("advances steps, clears transient fields, and completes after the last step", () => {
    const roles = [role("reader"), role("writer")];
    const def = definition([roleStep("one", "reader"), roleStep("two", "writer")]);
    const before = run({
      roles,
      definition: def,
      step: 0,
      active: active(),
      gateId: "gate-x",
      reason: "why",
      loop: { phase: "review", reviews: 2 },
      stepFailures: { count: 1, problem: "bad" },
      reports: [report("one", "reader", { summary: "done" })],
      permissions: undefined,
    } as Partial<TeamRun>);
    const next = advanceTeamStep(before);
    expect(next).toMatchObject({
      step: 1,
      active: null,
      gateId: null,
      reason: null,
      status: "ready",
      loop: { phase: "plan", reviews: 0 },
      stepFailures: { count: 1, problem: "bad" },
    });
    expect(next.reports).toEqual(before.reports);
    expect(before.step).toBe(0);
    const end = advanceTeamStep(next);
    expect(end).toMatchObject({
      step: 2,
      active: null,
      gateId: null,
      reason: null,
      status: "completed",
      loop: { phase: "plan", reviews: 0 },
    });
  });
});
