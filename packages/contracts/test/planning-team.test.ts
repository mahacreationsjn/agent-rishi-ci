import { describe, expect, it } from "vitest";
import {
  BUILT_IN_PLANNING_TEAM,
  PlanningApprovalDecision,
  PlanningEstimateReport,
  PlanningIssueReport,
  PlanningReport,
  PlanningReviewReport,
  PlanningTeamDefinition,
  PlanReport,
  ResearchReport,
} from "../src";

const research = {
  problem: "Show the condition that blocked a project run.",
  findings: [
    { id: "f1", summary: "The server emits a held event.", evidenceRefs: ["events.ts:42"] },
  ],
  constraints: ["Keep existing events compatible."],
  openQuestions: [{ id: "q1", question: "What is shown after reconnect?", blocking: true }],
};

const plan = {
  planVersion: 2,
  goal: "Make budget holds visible.",
  inScope: ["Project run panel"],
  outOfScope: ["New budget settings"],
  tasks: [
    {
      taskKey: "state",
      title: "Render state",
      description: "Read the existing run status.",
      acceptanceCriteria: ["A held run shows its reason."],
      dependencies: [],
    },
    {
      taskKey: "test",
      title: "Cover reconnect",
      description: "Test a held run after reconnection.",
      acceptanceCriteria: ["Reconnecting preserves the held label."],
      dependencies: ["state"],
    },
  ],
  risks: ["An out-of-order event can replace the status."],
  questionResolutions: [
    { questionId: "q1", status: "resolved", answer: "Show the last held state." },
  ],
  addressedFindingIds: ["review-f1"],
};

const review = {
  planVersion: 2,
  verdict: "approved",
  summary: "The plan covers reconnect behavior.",
  blockingFindings: [],
};

const estimate = {
  planVersion: 2,
  estimateVersion: 1,
  costByTaskUsd: [
    { taskKey: "state", costUsd: 1 },
    { taskKey: "test", costUsd: 2 },
  ],
  estimatedRangeUsd: { low: 2, high: 4 },
  requestedCapUsd: 5,
  assumptions: ["Existing integration fixtures are reusable."],
  modelPlan: [
    { taskKey: "state", source: "sign-in:codex", model: "default" },
    { taskKey: "test", source: "sign-in:codex", model: "default" },
  ],
};

const issues = {
  approvalId: "a1",
  planVersion: 2,
  issues: [{ taskKey: "state", issueNumber: 42, url: "https://github.com/example/repo/issues/42" }],
  pendingTasks: [{ taskKey: "test", reason: "awaiting_reconciliation" }],
};

describe("Planning Team", () => {
  it("keeps the PM as lead, queues exhausted reviews, then gates issue creation", () => {
    expect(
      PlanningTeamDefinition.parse(JSON.parse(JSON.stringify(BUILT_IN_PLANNING_TEAM))),
    ).toEqual(BUILT_IN_PLANNING_TEAM);
    const [research, review, estimate, approval, issues] = BUILT_IN_PLANNING_TEAM.steps;
    expect(review).toMatchObject({
      differentProvider: true,
      roundsPerCycle: 3,
      additionalAutomaticCycles: 1,
      onExhausted: "queue",
    });
    expect(approval.actions).toEqual(["approve", "revise_plan", "reduce_budget", "cancel"]);
    expect(
      PlanningTeamDefinition.safeParse({
        ...BUILT_IN_PLANNING_TEAM,
        steps: [research, review, estimate, issues, approval],
      }).success,
    ).toBe(false);
  });

  it("pins owner responses to the plan and estimate versions", () => {
    expect(
      PlanningApprovalDecision.safeParse({ action: "approve", planVersion: 2, approvedCapUsd: 5 })
        .success,
    ).toBe(false);
    expect(
      PlanningApprovalDecision.parse({
        action: "revise_plan",
        planVersion: 2,
        estimateVersion: 1,
        targetBudgetUsd: 4,
      }),
    ).toEqual({ action: "revise_plan", planVersion: 2, estimateVersion: 1, targetBudgetUsd: 4 });
    expect(
      PlanningApprovalDecision.parse({
        action: "approve",
        planVersion: 2,
        estimateVersion: 1,
        approvedCapUsd: 5,
      }).action,
    ).toBe("approve");
  });

  it("round-trips the five reports with their input lineage", () => {
    for (const [index, [kind, report]] of Object.entries({
      research,
      plan,
      review,
      estimate,
      issues,
    }).entries()) {
      const envelope = {
        id: `report-${index}`,
        projectId: "p1",
        runId: "run1",
        stepId: kind,
        roleId: kind,
        schemaVersion: 1,
        inputReportIds: index === 0 ? [] : [`report-${index - 1}`],
        recordedAt: "2026-12-01T10:00:00.000Z",
        kind,
        report,
      };
      expect(PlanningReport.parse(JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
    }
  });

  it("requires evidence and rejects duplicate task identities, unknown dependencies and cycles", () => {
    expect(
      ResearchReport.safeParse({
        ...research,
        findings: [{ ...research.findings[0], evidenceRefs: [] }],
      }).success,
    ).toBe(false);
    const [first, second] = plan.tasks;
    expect(PlanReport.safeParse({ ...plan, tasks: [first, first] }).success).toBe(false);
    expect(
      PlanReport.safeParse({
        ...plan,
        tasks: [first, { ...second, dependencies: ["unknown"] }],
      }).success,
    ).toBe(false);
    expect(
      PlanReport.safeParse({
        ...plan,
        tasks: [{ ...first, dependencies: ["test"] }, second],
      }).success,
    ).toBe(false);
  });

  it("keeps blockers, cost coverage and issue reconciliation unambiguous", () => {
    const findings = [
      { id: "f1", reason: "No reconnect test", taskKey: "test", requiredChange: "Add it" },
    ];
    expect(PlanningReviewReport.safeParse({ ...review, blockingFindings: findings }).success).toBe(
      false,
    );
    expect(
      PlanningReviewReport.parse({
        ...review,
        verdict: "changes_requested",
        blockingFindings: findings,
      }).verdict,
    ).toBe("changes_requested");
    expect(
      PlanningEstimateReport.safeParse({
        ...estimate,
        modelPlan: [estimate.modelPlan[0]],
      }).success,
    ).toBe(false);
    expect(
      PlanningEstimateReport.safeParse({
        ...estimate,
        estimatedRangeUsd: { low: 10, high: 1 },
      }).success,
    ).toBe(false);
    expect(
      PlanningIssueReport.safeParse({
        ...issues,
        pendingTasks: [{ taskKey: "state", reason: "not_created" }],
      }).success,
    ).toBe(false);
  });
});
