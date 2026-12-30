import { z } from "zod";
import { Id, StepFailures, Timestamp } from "./common";
import { AnsweringModels, ReportModel } from "./model-proof";
import {
  ROLE_FIELDS,
  RoleTemplateFile,
  RoleTemplateFileOrigin,
  RoleTemplateId,
} from "./role-templates";

const StepId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const Title = z.string().trim().min(1).max(100);
const TeamStep = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("role"),
    id: StepId,
    role: RoleTemplateId,
    inputs: z.array(StepId).max(30).default([]),
  }),
  z.strictObject({
    kind: z.literal("parallel_validate"),
    id: StepId,
    role: RoleTemplateId,
    families: z.array(z.string().min(1)).min(2).max(5).default(["gpt", "claude", "glm"]),
    inputs: z.array(StepId).max(30).default([]),
  }),
  z.strictObject({
    kind: z.literal("review_loop"),
    id: StepId,
    planner: RoleTemplateId,
    reviewer: RoleTemplateId,
    maxRounds: z.int().min(1).max(10),
    approveField: ROLE_FIELDS,
    inputs: z.array(StepId).max(30).default([]),
  }),
  z.strictObject({ kind: z.literal("owner_approval"), id: StepId, title: Title }),
]);
export type TeamStep = z.infer<typeof TeamStep>;

/** A versioned flow with named roles, explicit report inputs, bounded reviews and owner gates. */
export const TeamDefinitionFile = z
  .strictObject({
    kind: z.literal("team"),
    version: z.literal(1),
    id: RoleTemplateId,
    name: Title,
    steps: z.array(TeamStep).min(1).max(30),
    budget: z.strictObject({ limitUsd: z.number().positive() }).optional(),
  })
  .superRefine(({ steps }, ctx) => {
    const ids = new Set<string>();
    const reports = new Set<string>();
    for (const [index, step] of steps.entries()) {
      if (ids.has(step.id))
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "id"],
          message: "Step IDs must be unique",
        });
      if (
        "inputs" in step &&
        (new Set(step.inputs).size !== step.inputs.length ||
          step.inputs.some((id) => !reports.has(id)))
      )
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "inputs"],
          message: "Each input must name a distinct earlier report step",
        });
      if (step.kind === "review_loop" && step.planner === step.reviewer)
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "reviewer"],
          message: "A review must use a different role",
        });
      ids.add(step.id);
      if (step.kind !== "owner_approval") reports.add(step.id);
    }
  });
export type TeamDefinitionFile = z.infer<typeof TeamDefinitionFile>;

export const TeamCatalogResponse = z.strictObject({
  teams: z.array(
    z.strictObject({
      definition: TeamDefinitionFile,
      origin: RoleTemplateFileOrigin,
      unavailable: z.string().nullable(),
    }),
  ),
  errors: z.array(z.strictObject({ origin: RoleTemplateFileOrigin, message: z.string() })),
});
export type TeamCatalogResponse = z.infer<typeof TeamCatalogResponse>;

export const TeamReportValue = z.union([z.string().max(64_000), z.number().finite(), z.boolean()]);
export const TeamReport = z.strictObject({
  id: Id,
  projectId: Id,
  runId: Id,
  stepId: StepId,
  sessionId: Id,
  roleId: RoleTemplateId,
  provider: z.string(),
  /** Absent: a report from before this was kept, or one of several sessions. */
  model: ReportModel.optional(),
  schemaVersion: z.literal(1),
  inputReportIds: z.array(Id),
  recordedAt: Timestamp,
  fields: z.record(ROLE_FIELDS, TeamReportValue),
});
export type TeamReport = z.infer<typeof TeamReport>;

export const StartTeamRun = z.strictObject({ goal: z.string().trim().min(1).max(12_000) });
export const ResumeTeamRun = z.strictObject({
  context: z.string().trim().min(1).max(12_000).optional(),
});
export const TeamGateDecision = z.strictObject({
  gateId: Id,
  action: z.enum(["approve", "cancel"]),
});
export type TeamGateDecision = z.infer<typeof TeamGateDecision>;
export const TeamBudgetRaise = z.strictObject({
  roleId: RoleTemplateId.optional(),
  limitUsd: z.number().positive(),
});
export type TeamBudgetRaise = z.infer<typeof TeamBudgetRaise>;

export const ParallelSlotState = z.strictObject({
  family: z.string().min(1),
  model: z.string().min(1).nullable(),
  provider: z.string().nullable(),
  sessionId: Id.nullable(),
  status: z.enum(["pending", "running", "completed", "failed"]),
  report: z.record(ROLE_FIELDS, TeamReportValue).nullable().default(null),
  error: z.string().nullable().default(null),
  counted: z.boolean().default(false),
  failures: StepFailures.optional(),
  answered: AnsweringModels.optional(),
});
export type ParallelSlotState = z.infer<typeof ParallelSlotState>;

export const TeamRun = z.strictObject({
  id: Id,
  projectId: Id,
  definition: TeamDefinitionFile,
  roles: z.array(RoleTemplateFile),
  goal: StartTeamRun.shape.goal,
  context: z.array(z.string()),
  step: z.int().nonnegative(),
  status: z.enum([
    "ready",
    "running",
    "waiting_model",
    "waiting_permission",
    "waiting_budget",
    "queued",
    "awaiting_approval",
    "completed",
    "cancelled",
  ]),
  reason: z.string().nullable(),
  reports: z.array(TeamReport),
  loop: z.strictObject({ phase: z.enum(["plan", "review"]), reviews: z.int().nonnegative() }),
  /** Claimed session and the exact report IDs supplied to it, written before dispatch. */
  active: z
    .strictObject({ sessionId: Id, inputReportIds: z.array(Id), counted: z.boolean() })
    .nullable(),
  /** A `parallel_validate` step's slots, which count their own. */
  stepFailures: StepFailures.optional(),
  parallel: z.array(ParallelSlotState).nullable().optional(),
  gateId: Id.nullable(),
  /** Exact models of its roles outside the owner's list, as the approval names them. */
  unlistedModels: z.array(z.string()).optional(),
  /** Permission confirmation covers this run’s immutable role definitions. */
  permissionApproval: z.strictObject({ gateId: Id, approvedAt: Timestamp }).optional(),
  runLimitUsd: z.number().positive().optional(),
  roleLimitsUsd: z.record(RoleTemplateId, z.number().positive()).optional(),
  approvals: z.array(TeamGateDecision.extend({ stepId: StepId, decidedAt: Timestamp })),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type TeamRun = z.infer<typeof TeamRun>;

export function teamRoleLimit(run: TeamRun, roleId: string): number | undefined {
  if (run.roleLimitsUsd && Object.hasOwn(run.roleLimitsUsd, roleId))
    return run.roleLimitsUsd[roleId];
  return run.roles.find((role) => role.id === roleId)?.budget?.limitUsd;
}
