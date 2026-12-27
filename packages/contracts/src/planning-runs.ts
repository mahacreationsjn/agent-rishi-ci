import { z } from "zod";
import { Id, Timestamp } from "./common";
import { PlanningReport, PlanningTaskKey } from "./planning-reports";

export const planningApprovalInboxId = (runId: string) => `planning-approval:${runId}`;

export const planningApprovalRevisionKey = (plan: number, estimate: number) =>
  `${plan}:${estimate}`;
export const planningStepWorkKey = (sessionId: string) => `planning-step:${sessionId}`;
/**
 * Whether a session is a step of a planning run. Its team says so, which only the server sets: a
 * caller may choose any work key.
 */
export const isPlanningStep = (session: { workKey: string; team?: unknown }) =>
  Boolean(session.team) && session.workKey.startsWith(planningStepWorkKey(""));

export const StartPlanningRun = z.strictObject({
  goal: z.string().trim().min(1).max(12_000),
  targetBudgetUsd: z.number().finite().nonnegative().optional(),
  maxReviewCycles: z.int().min(1).max(10).optional(),
});
export const ResumePlanningRun = z.strictObject({
  evidence: z.string().trim().min(1).max(12_000).optional(),
});
export const PlanningModelStage = z.enum(["research", "plan", "review", "estimate"]);
export type PlanningModelStage = z.infer<typeof PlanningModelStage>;

export const PlanningRun = z.strictObject({
  id: Id,
  projectId: Id,
  goal: StartPlanningRun.shape.goal,
  targetBudgetUsd: z.number().finite().nonnegative().nullable(),
  lowerCapThanUsd: z.number().finite().positive().optional(),
  budgetReplans: z.int().nonnegative().optional(),
  stage: z.enum([...PlanningModelStage.options, "approval", "issues", "document"]),
  status: z.enum([
    "ready",
    "running",
    "waiting_model",
    "waiting_budget",
    "queued",
    "awaiting_approval",
    "completed",
    "cancelled",
  ]),
  reason: z.string().nullable(),
  reports: z.array(PlanningReport),
  context: z.array(z.string()),
  planProvider: z.string().nullable(),
  reviewsDispatched: z.int().nonnegative(),
  maxReviewCycles: z.int().min(1).max(10).optional(),
  automaticCycles: z.int().nonnegative(),
  active: z.strictObject({ sessionId: Id, counted: z.boolean() }).nullable(),
  approval: z
    .strictObject({
      id: Id,
      planVersion: z.int().positive(),
      estimateVersion: z.int().positive(),
      approvedCapUsd: z.number().finite().nonnegative(),
      approvedAt: Timestamp,
    })
    .nullable(),
  /** The repository its card named when it asked for the approval. */
  askedRepository: z.string().nullable().optional(),
  approvedRepository: z.string().nullable(),
  /** Local handoff and its pending or saved path. Null selects GitHub; older runs may omit it. */
  workspaceOutput: z
    .strictObject({
      path: z
        .string()
        .regex(/^plans\/[a-f0-9-]{36}\.md$/)
        .nullable(),
    })
    .nullish(),
  claimedTask: PlanningTaskKey.nullable(),
  /** The project manager that started it, and who else asked for it (`StartedBy.reportTo`). */
  askedBy: z
    .strictObject({ sessionId: Id, reportTo: z.literal("orchestrator").optional() })
    .optional(),
  /** The current step's sessions that failed in a row, and what the next one is told of it. */
  stepFailures: z.strictObject({ count: z.int().positive(), problem: z.string() }).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type PlanningRun = z.infer<typeof PlanningRun>;
