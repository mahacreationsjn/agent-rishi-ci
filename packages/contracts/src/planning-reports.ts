import { z } from "zod";
import { Id, Timestamp } from "./common";
import { SessionModelSource } from "./model-profiles";
import { RoleTemplateId } from "./role-templates";

/** An issue handoff uses this key with the run ID to recognize the same task on replay. */
export const PlanningTaskKey = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

const Text = z.string().trim().min(1);
const Version = z.int().positive();
const Usd = z.number().finite().nonnegative();

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

const ResearchFinding = z.strictObject({
  id: Id,
  summary: Text,
  evidenceRefs: z.array(Text).min(1),
});

const ResearchQuestion = z.strictObject({
  id: Id,
  question: Text,
  blocking: z.boolean(),
});

export const ResearchEvidenceSource = z.strictObject({
  id: Id,
  url: z.url(),
  date: Text,
  source: Text,
  claim: Text,
});
export type ResearchEvidenceSource = z.infer<typeof ResearchEvidenceSource>;

/** What Planner reads before proposing work. Evidence is referenced by ID, path or URL. */
export const ResearchReport = z
  .strictObject({
    problem: Text,
    findings: z.array(ResearchFinding),
    constraints: z.array(Text),
    openQuestions: z.array(ResearchQuestion),
    sources: z.array(ResearchEvidenceSource).optional(),
  })
  .refine((report) => unique(report.findings.map((finding) => finding.id)), {
    path: ["findings"],
    message: "Research findings must have unique IDs",
  })
  .refine((report) => unique(report.openQuestions.map((question) => question.id)), {
    path: ["openQuestions"],
    message: "Research questions must have unique IDs",
  })
  .refine((report) => !report.sources || unique(report.sources.map((entry) => entry.id)), {
    path: ["sources"],
    message: "Research evidence sources must have unique IDs",
  });
export type ResearchReport = z.infer<typeof ResearchReport>;

export const PlanningTask = z.strictObject({
  taskKey: PlanningTaskKey,
  title: Text,
  description: Text,
  acceptanceCriteria: z.array(Text).min(1),
  dependencies: z.array(PlanningTaskKey).refine(unique, "List each dependency once"),
});
export type PlanningTask = z.infer<typeof PlanningTask>;

const QuestionResolution = z.discriminatedUnion("status", [
  z.strictObject({ questionId: Id, status: z.literal("resolved"), answer: Text }),
  z.strictObject({ questionId: Id, status: z.literal("open"), reason: Text }),
]);

/** The canonical plan for review, estimation, owner approval and issue creation. */
export const PlanReport = z
  .strictObject({
    planVersion: Version,
    goal: Text,
    inScope: z.array(Text).min(1),
    outOfScope: z.array(Text),
    tasks: z.array(PlanningTask).min(1),
    risks: z.array(Text),
    questionResolutions: z.array(QuestionResolution),
    addressedFindingIds: z.array(Id).refine(unique, "List each addressed finding once"),
  })
  .refine((report) => unique(report.questionResolutions.map((entry) => entry.questionId)), {
    path: ["questionResolutions"],
    message: "A research question may have one resolution",
  })
  .superRefine((report, ctx) => {
    const keys = report.tasks.map((task) => task.taskKey);
    const keySet = new Set(keys);
    if (keySet.size !== keys.length) {
      ctx.addIssue({ code: "custom", path: ["tasks"], message: "Task keys must be unique" });
      return;
    }
    const missing = report.tasks.flatMap((task, index) =>
      task.dependencies.filter((key) => !keySet.has(key)).map((key) => ({ index, key })),
    );
    for (const { index, key } of missing) {
      ctx.addIssue({
        code: "custom",
        path: ["tasks", index, "dependencies"],
        message: `Unknown task dependency ${key}`,
      });
    }
    if (!missing.length && hasDependencyCycle(report.tasks)) {
      ctx.addIssue({
        code: "custom",
        path: ["tasks"],
        message: "Task dependencies contain a cycle",
      });
    }
  });
export type PlanReport = z.infer<typeof PlanReport>;

function hasDependencyCycle(tasks: readonly PlanningTask[]): boolean {
  const remaining = new Map<string, number>();
  const dependants = new Map<string, string[]>();
  const ready: string[] = [];
  for (const task of tasks) {
    remaining.set(task.taskKey, task.dependencies.length);
    if (!task.dependencies.length) ready.push(task.taskKey);
    for (const key of task.dependencies) {
      const next = dependants.get(key) ?? [];
      next.push(task.taskKey);
      dependants.set(key, next);
    }
  }
  for (const key of ready) {
    for (const dependant of dependants.get(key) ?? []) {
      const left = (remaining.get(dependant) ?? 0) - 1;
      remaining.set(dependant, left);
      if (left === 0) ready.push(dependant);
    }
  }
  return ready.length !== tasks.length;
}

const BlockingFinding = z.strictObject({
  id: Id,
  reason: Text,
  /** Null means the finding applies to the plan as a whole. */
  taskKey: PlanningTaskKey.nullable(),
  requiredChange: Text,
  /** The missing evidence Researcher should investigate before Planner revises. */
  researchQuestion: Text.optional(),
});

/** The verdict applies to exactly the plan version in this report. */
export const PlanningReviewReport = z
  .strictObject({
    planVersion: Version,
    verdict: z.enum(["approved", "changes_requested"]),
    summary: Text,
    blockingFindings: z.array(BlockingFinding),
  })
  .refine((report) => unique(report.blockingFindings.map((finding) => finding.id)), {
    path: ["blockingFindings"],
    message: "Blocking finding IDs must be unique",
  })
  .refine((report) => (report.verdict === "approved") === (report.blockingFindings.length === 0), {
    path: ["blockingFindings"],
    message: "An approval has no blockers and a request for changes has at least one",
  });
export type PlanningReviewReport = z.infer<typeof PlanningReviewReport>;

const EstimatedRangeUsd = z
  .strictObject({ low: Usd, high: Usd })
  .refine((range) => range.low <= range.high, {
    path: ["high"],
    message: "The high estimate must be at least the low estimate",
  });

/** Budget Estimator's report for the exact plan reviewed. The cap is the requested limit. */
export const PlanningEstimateReport = z
  .strictObject({
    planVersion: Version,
    estimateVersion: Version,
    costByTaskUsd: z.array(z.strictObject({ taskKey: PlanningTaskKey, costUsd: Usd })).min(1),
    estimatedRangeUsd: EstimatedRangeUsd,
    requestedCapUsd: Usd,
    assumptions: z.array(Text),
    /** A lower cap requires a revised scope and fresh review before any owner gate. */
    scopeChangeRequired: Text.optional(),
    modelPlan: z
      .array(z.strictObject({ taskKey: PlanningTaskKey, source: SessionModelSource, model: Text }))
      .min(1),
  })
  .refine((report) => unique(report.costByTaskUsd.map((entry) => entry.taskKey)), {
    path: ["costByTaskUsd"],
    message: "Each task needs one cost estimate",
  })
  .refine(
    (report) => {
      const tasks = new Set(report.costByTaskUsd.map((entry) => entry.taskKey));
      return (
        report.modelPlan.length === tasks.size &&
        unique(report.modelPlan.map((entry) => entry.taskKey)) &&
        report.modelPlan.every((entry) => tasks.has(entry.taskKey))
      );
    },
    { path: ["modelPlan"], message: "Model choices and cost estimates must cover the same tasks" },
  );
export type PlanningEstimateReport = z.infer<typeof PlanningEstimateReport>;

const IssueReceipt = z.strictObject({
  taskKey: PlanningTaskKey,
  issueNumber: z.int().positive(),
  url: z.url({ protocol: /^https?$/ }),
});

const PendingTask = z.strictObject({
  taskKey: PlanningTaskKey,
  reason: z.enum(["not_created", "waiting_dependency", "awaiting_reconciliation"]),
});

/** Task Manager's issued and outstanding work, for the PM and restart reconciliation. */
export const PlanningIssueReport = z
  .strictObject({
    approvalId: Id,
    planVersion: Version,
    issues: z.array(IssueReceipt),
    pendingTasks: z.array(PendingTask),
  })
  .refine(
    (report) => unique([...report.issues, ...report.pendingTasks].map((entry) => entry.taskKey)),
    {
      path: ["pendingTasks"],
      message: "Each task must appear only once across issued and pending work",
    },
  );
export type PlanningIssueReport = z.infer<typeof PlanningIssueReport>;

const ReportMetadata = {
  id: Id,
  projectId: Id,
  runId: Id,
  stepId: Id,
  roleId: RoleTemplateId,
  schemaVersion: z.literal(1),
  inputReportIds: z.array(Id).refine(unique, "List each input report once"),
  recordedAt: Timestamp,
};

/** Server-recorded metadata links each report to the exact inputs it consumed. */
export const PlanningReport = z.discriminatedUnion("kind", [
  z.strictObject({ ...ReportMetadata, kind: z.literal("research"), report: ResearchReport }),
  z.strictObject({ ...ReportMetadata, kind: z.literal("plan"), report: PlanReport }),
  z.strictObject({ ...ReportMetadata, kind: z.literal("review"), report: PlanningReviewReport }),
  z.strictObject({
    ...ReportMetadata,
    kind: z.literal("estimate"),
    report: PlanningEstimateReport,
  }),
  z.strictObject({ ...ReportMetadata, kind: z.literal("issues"), report: PlanningIssueReport }),
]);
export type PlanningReport = z.infer<typeof PlanningReport>;
