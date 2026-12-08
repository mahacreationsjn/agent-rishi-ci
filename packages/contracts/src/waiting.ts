import { z } from "zod";
import { Id, Timestamp } from "./common";

export const WaitingBlockerKind = z.enum([
  "connection_outage",
  "model_unavailable",
  "runner_disconnected",
  "budget",
  "approval",
  "permission",
  "conflict_queue",
  "other",
]);
export type WaitingBlockerKind = z.infer<typeof WaitingBlockerKind>;

/** One waiting session, planning run, team run, or automation run in the unified view. */
export const WaitingRunEntry = z.strictObject({
  id: z.string(),
  kind: z.enum(["session", "planning", "team", "automation"]),
  entityId: z.string(),
  projectId: Id.nullable(),
  projectName: z.string().nullable(),
  title: z.string(),
  workKey: z.string().nullable(),
  /** The most recent completed step or milestone before waiting. */
  lastCompletedStep: z.string(),
  blockerKind: WaitingBlockerKind,
  /** Stable grouping key so N runs blocked by one outage collapse into one group/notice. */
  blockerKey: z.string(),
  blocker: z.string(),
  /** Event or person that clears the blocker (e.g. connection recovery or owner approval). */
  clearedBy: z.string(),
  autoResumes: z.boolean(),
  /** True only when the owner's decision is needed (e.g. budget approval, permissions, plan sign-off). */
  actionRequired: z.boolean(),
  inboxItemId: Id.nullable(),
  since: Timestamp,
});
export type WaitingRunEntry = z.infer<typeof WaitingRunEntry>;

/** Runs grouped under a shared outage or blocker so one notice covers all affected runs. */
export const WaitingOutageGroup = z.strictObject({
  blockerKey: z.string(),
  blockerKind: WaitingBlockerKind,
  blocker: z.string(),
  clearedBy: z.string(),
  count: z.int().positive(),
  autoResumes: z.boolean(),
  actionRequired: z.boolean(),
  inboxItemId: Id.nullable(),
  runIds: z.array(z.string()),
});
export type WaitingOutageGroup = z.infer<typeof WaitingOutageGroup>;

/** Response for `GET /api/waiting` and `why_waiting`. */
export const WaitingViewResponse = z.strictObject({
  items: z.array(WaitingRunEntry),
  groups: z.array(WaitingOutageGroup),
  actionRequiredCount: z.int().nonnegative(),
  autoResumeCount: z.int().nonnegative(),
});
export type WaitingViewResponse = z.infer<typeof WaitingViewResponse>;
