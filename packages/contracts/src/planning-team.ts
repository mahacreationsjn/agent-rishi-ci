import { z } from "zod";

const APPROVAL_ACTIONS = ["approve", "revise_plan", "reduce_budget", "cancel"] as const;
export const PlanningApprovalAction = z.enum(APPROVAL_ACTIONS);
export type PlanningApprovalAction = z.infer<typeof PlanningApprovalAction>;

const Revision = {
  planVersion: z.int().positive(),
  estimateVersion: z.int().positive(),
  comment: z.string().trim().min(1).optional(),
};

const TargetBudget = z.number().finite().nonnegative().optional();

/** The owner responds to the exact plan and estimate shown on their card. */
export const PlanningApprovalDecision = z.discriminatedUnion("action", [
  z.strictObject({
    ...Revision,
    action: z.literal("approve"),
    approvedCapUsd: z.number().finite().nonnegative(),
  }),
  z.strictObject({ ...Revision, action: z.literal("revise_plan"), targetBudgetUsd: TargetBudget }),
  z.strictObject({
    ...Revision,
    action: z.literal("reduce_budget"),
    targetBudgetUsd: TargetBudget,
  }),
  z.strictObject({ ...Revision, action: z.literal("cancel") }),
]);
export type PlanningApprovalDecision = z.infer<typeof PlanningApprovalDecision>;

const ResearchStep = z.strictObject({
  kind: z.literal("role"),
  role: z.literal("researcher"),
  report: z.literal("research"),
});
const ReviewStep = z.strictObject({
  kind: z.literal("review_loop"),
  planner: z.literal("planner"),
  reviewer: z.literal("reviewer"),
  reports: z.tuple([z.literal("plan"), z.literal("review")]),
  differentProvider: z.literal(true),
  roundsPerCycle: z.int().positive(),
  additionalAutomaticCycles: z.int().nonnegative(),
  onExhausted: z.literal("queue"),
});
const EstimateStep = z.strictObject({
  kind: z.literal("role"),
  role: z.literal("budget-estimator"),
  report: z.literal("estimate"),
});
const ApprovalStep = z.strictObject({
  kind: z.literal("owner_approval"),
  actions: z.tuple([
    z.literal("approve"),
    z.literal("revise_plan"),
    z.literal("reduce_budget"),
    z.literal("cancel"),
  ]),
});
const IssueStep = z.strictObject({
  kind: z.literal("role"),
  role: z.literal("task-manager"),
  report: z.literal("issues"),
});

/** GET /api/teams/planning. The built-in flow has its owner gate before issue creation. */
export const PlanningTeamDefinition = z.strictObject({
  id: z.literal("planning"),
  version: z.literal(1),
  name: z.string().min(1),
  leadRole: z.literal("pm"),
  steps: z.tuple([ResearchStep, ReviewStep, EstimateStep, ApprovalStep, IssueStep]),
});
export type PlanningTeamDefinition = z.infer<typeof PlanningTeamDefinition>;

export const BUILT_IN_PLANNING_TEAM = {
  id: "planning",
  version: 1,
  name: "Planning Team",
  leadRole: "pm",
  steps: [
    { kind: "role", role: "researcher", report: "research" },
    {
      kind: "review_loop",
      planner: "planner",
      reviewer: "reviewer",
      reports: ["plan", "review"],
      differentProvider: true,
      roundsPerCycle: 3,
      additionalAutomaticCycles: 1,
      onExhausted: "queue",
    },
    { kind: "role", role: "budget-estimator", report: "estimate" },
    { kind: "owner_approval", actions: [...APPROVAL_ACTIONS] },
    { kind: "role", role: "task-manager", report: "issues" },
  ],
} satisfies PlanningTeamDefinition;
