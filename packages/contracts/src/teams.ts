import { z } from "zod";
import { Id, StepFailures, Timestamp } from "./common";
import { CheckedCitation, MAX_CITATIONS } from "./evidence";
import { AnsweringModels, ReportModel } from "./model-proof";
import {
  MAX_REPORT_TEXT,
  ROLE_FIELDS,
  RoleTemplateFile,
  RoleTemplateFileOrigin,
  RoleTemplateId,
} from "./role-templates";

const StepId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const Title = z.string().trim().min(1).max(100);
/** An earlier step's report: the whole of it, or the fields a role needs. */
const StepInput = z.union([
  StepId,
  z.strictObject({ step: StepId, fields: z.array(ROLE_FIELDS).min(1).max(50) }),
]);
export type StepInput = z.infer<typeof StepInput>;
export const inputStep = (input: StepInput): string =>
  typeof input === "string" ? input : input.step;
const StepInputs = z.array(StepInput).max(30).default([]);
const TeamStep = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("role"),
    id: StepId,
    role: RoleTemplateId,
    inputs: StepInputs,
  }),
  z.strictObject({
    kind: z.literal("parallel_validate"),
    id: StepId,
    role: RoleTemplateId,
    families: z.array(z.string().min(1)).min(2).max(5).default(["gpt", "claude", "glm"]),
    inputs: StepInputs,
  }),
  z.strictObject({
    kind: z.literal("review_loop"),
    id: StepId,
    planner: RoleTemplateId,
    reviewer: RoleTemplateId,
    maxRounds: z.int().min(1).max(10),
    approveField: ROLE_FIELDS,
    inputs: StepInputs,
  }),
  z.strictObject({ kind: z.literal("owner_approval"), id: StepId, title: Title }),
]);
export type TeamStep = z.infer<typeof TeamStep>;

/** The most background files a team names, and the most they hold together. */
export const MAX_CONTEXT_FILES = 20;
export const MAX_CONTEXT_BYTES = 200 * 1024;
/** A file of the project as Git names it: from its root, with forward slashes. */
const ContextPath = z
  .string()
  .max(500)
  .refine(
    (path) =>
      // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is refused
      !/[\\:\u0000-\u001f]/.test(path) &&
      path.split("/").every((part) => part.trim() && !/^(?:\.|\.\.|\.git)$/i.test(part)),
    "Name a file inside the project: docs/plan.md",
  );

/** A versioned flow with named roles, explicit report inputs, bounded reviews and owner gates. */
export const TeamDefinitionFile = z
  .strictObject({
    kind: z.literal("team"),
    version: z.literal(1),
    id: RoleTemplateId,
    name: Title,
    steps: z.array(TeamStep).min(1).max(30),
    /** Every role works in a checkout of the commit the run starts on. */
    code: z.literal("commit").optional(),
    /** Files of the project that every role is given, as they were when the run started. */
    context: z
      .array(ContextPath)
      .min(1)
      .max(MAX_CONTEXT_FILES)
      .refine((files) => new Set(files).size === files.length, "Name each file once")
      .optional(),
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
      const inputs = "inputs" in step ? step.inputs.map(inputStep) : [];
      if (new Set(inputs).size !== inputs.length || inputs.some((id) => !reports.has(id)))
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

export const TeamReportValue = z.union([
  z.string().max(MAX_REPORT_TEXT),
  z.number().finite(),
  z.boolean(),
  z.array(CheckedCitation).max(MAX_CITATIONS),
]);

/** How big a role's prompt was, in tokens as Agent Rishi counts them, and what its model takes. */
export const InputSize = z.strictObject({
  tokens: z.int().nonnegative(),
  /** Null: nothing says so, and the size wasn't checked. */
  window: z.int().positive().nullable(),
});
export type InputSize = z.infer<typeof InputSize>;

/**
 * What a report's session had in front of it. `compacted`: its context was summarized while it
 * worked, which cost it part of its own `reading`, never its input: such a report isn't used.
 */
export const ReportContext = InputSize.extend({
  compacted: z.enum(["no", "reading", "unknown"]),
});
export type ReportContext = z.infer<typeof ReportContext>;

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
  context: ReportContext.optional(),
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
  context: InputSize.extend({ compacted: ReportContext.shape.compacted.optional() }).optional(),
});
export type ParallelSlotState = z.infer<typeof ParallelSlotState>;

/** The commit every role of a run reads, and how many changes of the project weren't in it. */
export const TeamCode = z.strictObject({
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  uncommitted: z.int().nonnegative(),
});
export type TeamCode = z.infer<typeof TeamCode>;

/** A background file as every role of a run was given it; its text is kept beside the run. */
export const TeamBackgroundFile = z.strictObject({
  path: z.string(),
  bytes: z.int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type TeamBackgroundFile = z.infer<typeof TeamBackgroundFile>;

export const TeamRun = z.strictObject({
  id: Id,
  projectId: Id,
  definition: TeamDefinitionFile,
  roles: z.array(RoleTemplateFile),
  goal: StartTeamRun.shape.goal,
  context: z.array(z.string()),
  code: TeamCode.optional(),
  background: z.array(TeamBackgroundFile).optional(),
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
    .strictObject({
      sessionId: Id,
      inputReportIds: z.array(Id),
      counted: z.boolean(),
      context: InputSize.optional(),
    })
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

/** What every role of a run shares, in words: its commit and background; null for neither. */
export function teamSharedLine({
  code,
  background,
}: Pick<TeamRun, "code" | "background">): string | null {
  const said: string[] = [];
  if (code) said.push(`Every role reads commit ${code.commit.slice(0, 8)}.`);
  if (code?.uncommitted === 1) said.push("1 uncommitted change isn't in it.");
  else if (code?.uncommitted) said.push(`${code.uncommitted} uncommitted changes aren't in it.`);
  if (background?.length) {
    said.push(`Every role was given ${background.map(({ path }) => path).join(", ")}.`);
  }
  return said.length ? said.join(" ") : null;
}
