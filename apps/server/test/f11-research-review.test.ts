import {
  type Connection,
  type PlanningRun,
  type ProviderInfo,
  ResearchReport,
  RoleTemplateFile,
} from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { taskMarker } from "../src/services/teams/planning-issues";
import {
  acceptReport,
  approvedPlanningInputs,
  decideApproval,
} from "../src/services/teams/planning-state";

const NOW = "2026-12-12T10:00:00.000Z";

function basePlanningRun(over: Partial<PlanningRun> = {}): PlanningRun {
  return {
    id: "plan-run-1",
    projectId: "p1",
    goal: "Build AI invoice automation SaaS",
    targetBudgetUsd: 10,
    stage: "research",
    status: "ready",
    reason: null,
    context: [],
    reports: [],
    planProvider: null,
    reviewsDispatched: 0,
    maxReviewCycles: 2,
    automaticCycles: 0,
    active: { sessionId: "s-1", counted: true },
    approval: null,
    approvedRepository: null,
    workspaceOutput: null,
    claimedTask: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

describe("F11.2 & F11.3 Research Evidence, Sarvam Review, and 2-Cycle Cap", () => {
  it("AT-12: persists structured ResearchEvidenceSource and rejects uncited or invalid sources", () => {
    const valid = {
      problem: "Manual invoice reconciliation slows SMB finance teams.",
      findings: [
        { id: "f1", summary: "SMB AP automation growing 18% YoY", evidenceRefs: ["src-1"] },
      ],
      constraints: ["Must support GST e-invoicing"],
      openQuestions: [],
      sources: [
        {
          id: "src-1",
          url: "https://example.com/smb-ap-report",
          date: "2026-11-15",
          source: "FinTech Market Report",
          claim: "SMB AP automation growing 18% YoY",
        },
      ],
    };

    const next = acceptReport(basePlanningRun(), valid, "opencode");
    expect(next.stage).toBe("plan");
    expect(next.reports).toHaveLength(1);

    // Unknown evidenceRef in findings fails closed.
    expect(() =>
      acceptReport(
        basePlanningRun(),
        {
          ...valid,
          findings: [{ id: "f1", summary: "Claim", evidenceRefs: ["missing-src"] }],
        },
        "opencode",
      ),
    ).toThrow(/unknown evidence ref/i);

    // Invalid URL in sources is rejected by schema.
    expect(() =>
      ResearchReport.parse({
        ...valid,
        sources: [{ ...valid.sources[0], url: "not-a-url" }],
      }),
    ).toThrow();
  });

  it("AT-3: caps PlanningRun review cycles at maxReviewCycles=2 and escalates on 2nd rejection", () => {
    const planReport = {
      planVersion: 1,
      goal: "Build MVP",
      inScope: ["Invoice parser"],
      outOfScope: [],
      tasks: [
        {
          taskKey: "parse-pdf",
          title: "Parse PDF",
          description: "Extract fields",
          acceptanceCriteria: ["95% accuracy"],
          dependencies: [],
        },
      ],
      risks: [],
      questionResolutions: [],
      addressedFindingIds: [],
    };

    // Plan v1 -> Review 1 (changes_requested) -> returns to plan.
    const afterPlan1 = acceptReport(basePlanningRun({ stage: "plan" }), planReport, "opencode");
    const afterReview1 = acceptReport(
      {
        ...afterPlan1,
        stage: "review",
        reviewsDispatched: 1,
        active: { sessionId: "s-rev-1", counted: true },
      },
      {
        planVersion: 1,
        verdict: "changes_requested",
        summary: "Add error handling task",
        blockingFindings: [
          {
            id: "bf-1",
            taskKey: "parse-pdf",
            reason: "Missing retry",
            requiredChange: "Add retry logic",
          },
        ],
      },
      "sarvam-ai",
    );
    expect(afterReview1.stage).toBe("plan");
    expect(afterReview1.status).toBe("ready");

    // Plan v2 -> Review 2 (changes_requested, reviewsDispatched === 2) -> stops at review_cycle_complete!
    const afterPlan2 = acceptReport(
      {
        ...afterReview1,
        stage: "plan",
        active: { sessionId: "s-plan-2", counted: true },
      },
      {
        ...planReport,
        planVersion: 2,
        tasks: [
          ...planReport.tasks,
          {
            taskKey: "retry-queue",
            title: "Retry queue",
            description: "Handle failures",
            acceptanceCriteria: ["Retries 3x"],
            dependencies: ["parse-pdf"],
          },
        ],
      },
      "opencode",
    );
    const afterReview2 = acceptReport(
      {
        ...afterPlan2,
        stage: "review",
        reviewsDispatched: 2,
        active: { sessionId: "s-rev-2", counted: true },
      },
      {
        planVersion: 2,
        verdict: "changes_requested",
        summary: "Still missing dead-letter alert",
        blockingFindings: [
          {
            id: "bf-2",
            taskKey: "retry-queue",
            reason: "Alert missing",
            requiredChange: "Add dead-letter alert",
          },
        ],
      },
      "sarvam-ai",
    );
    expect(afterReview2.status).toBe("queued");
    expect(afterReview2.reason).toBe("review_cycle_complete");
  });

  it("F11.3 & AT-5: RoleTemplateModel accepts sarvam-ai connection preference and taskMarker is deterministic", () => {
    const sarvamReviewer = RoleTemplateFile.parse({
      kind: "role_template",
      version: 1,
      id: "sarvam-reviewer",
      name: "Sarvam Reviewer",
      instructions: "Review plan independently.",
      model: { capability: "reasoning", preference: { kind: "connection", provider: "sarvam-ai" } },
      rights: ["read-repository"],
      report: [{ name: "approved", type: "boolean", required: true }],
    });
    expect(sarvamReviewer.model.preference).toEqual({
      kind: "connection",
      provider: "sarvam-ai",
    });

    // Idempotency marker for GitHub issue handoff is deterministic for (runId, taskKey).
    const m1 = taskMarker("run-42", "parse-pdf");
    const m2 = taskMarker("run-42", "parse-pdf");
    const m3 = taskMarker("run-42", "other-task");
    expect(m1).toBe(m2);
    expect(m1).not.toBe(m3);

    // Type-check sanity for Connection / ProviderInfo shapes used in Sarvam routing.
    const _unused: [Connection | null, ProviderInfo | null] = [null, null];
    expect(_unused).toHaveLength(2);
  });

  it("AT-4: enforces Owner Decision Gate versioning (409 stale_planning_approval) and fails closed before approval", () => {
    const planV1 = {
      id: "rep-plan-1",
      projectId: "p1",
      runId: "plan-run-1",
      stepId: "s-plan-1",
      roleId: "planner",
      schemaVersion: 1 as const,
      inputReportIds: [],
      recordedAt: NOW,
      kind: "plan" as const,
      report: {
        planVersion: 1,
        goal: "Build MVP",
        inScope: ["Parser"],
        outOfScope: [],
        tasks: [
          {
            taskKey: "parse-pdf",
            title: "Parse PDF",
            description: "Extract fields",
            acceptanceCriteria: ["95% accuracy"],
            dependencies: [],
          },
        ],
        risks: [],
        questionResolutions: [],
        addressedFindingIds: [],
      },
    };
    const estV1 = {
      id: "rep-est-1",
      projectId: "p1",
      runId: "plan-run-1",
      stepId: "s-est-1",
      roleId: "budget-estimator",
      schemaVersion: 1 as const,
      inputReportIds: ["rep-plan-1"],
      recordedAt: NOW,
      kind: "estimate" as const,
      report: {
        planVersion: 1,
        estimateVersion: 1,
        costByTaskUsd: [{ taskKey: "parse-pdf", costUsd: 1.5 }],
        estimatedRangeUsd: { low: 0.5, high: 1.5 },
        requestedCapUsd: 2,
        assumptions: ["Standard runs"],
        modelPlan: [],
      },
    };

    const awaiting = basePlanningRun({
      stage: "approval",
      status: "awaiting_approval",
      reports: [planV1, estV1],
    });

    // Fail closed: cannot resolve approved inputs before owner decision.
    expect(approvedPlanningInputs(awaiting)).toBeUndefined();

    // Owner requests revision on v1 -> moves back to plan; stale approval on v1:1 now throws 409!
    const revising = decideApproval(
      awaiting,
      { action: "revise_plan", planVersion: 1, estimateVersion: 1, comment: "Split task" },
      "acme/shop",
    );
    expect(revising.stage).toBe("plan");
    expect(revising.status).toBe("ready");

    expect(() =>
      decideApproval(
        revising,
        { action: "approve", planVersion: 1, estimateVersion: 1, approvedCapUsd: 2 },
        "acme/shop",
      ),
    ).toThrow(/superseded/i);

    // Approving current v2:2 succeeds and unlocks approvedPlanningInputs.
    const planV2 = {
      ...planV1,
      id: "rep-plan-2",
      report: { ...planV1.report, planVersion: 2 },
    };
    const estV2 = {
      ...estV1,
      id: "rep-est-2",
      report: { ...estV1.report, planVersion: 2, estimateVersion: 2 },
    };
    const awaitingV2 = basePlanningRun({
      stage: "approval",
      status: "awaiting_approval",
      reports: [planV1, estV1, planV2, estV2],
    });
    expect(() =>
      decideApproval(
        awaitingV2,
        { action: "approve", planVersion: 1, estimateVersion: 1, approvedCapUsd: 2 },
        "acme/shop",
      ),
    ).toThrow(/superseded/i);

    const approved = decideApproval(
      awaitingV2,
      { action: "approve", planVersion: 2, estimateVersion: 2, approvedCapUsd: 2 },
      "acme/shop",
    );
    expect(approved.stage).toBe("issues");
    expect(approved.approval?.planVersion).toBe(2);
    expect(approvedPlanningInputs(approved)?.plan.planVersion).toBe(2);
  });
});
