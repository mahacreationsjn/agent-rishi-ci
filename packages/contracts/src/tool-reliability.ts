import { z } from "zod";
import { Id, Timestamp } from "./common";
import { HandoffMetrics, HandoffReportRef } from "./handoff";

/**
 * Phase M6 contracts:
 * 1. Typed tool policies & telemetry (`ToolRetryPolicy`, `ToolMetricsSnapshot`)
 * 2. Proactive context checkpoint & auto-compaction boundaries (`ContextCheckpointSnapshot`)
 * 3. Continuous hygiene audit findings (`HygieneSweepReport`)
 */

export const CONTEXT_CHECKPOINT_DEFAULT_RATIO = 0.72;
export const CONTEXT_HANDOFF_FORCE_RATIO = 0.88;

export const ToolCallErrorCode = z.enum([
  "none",
  "unknown_tool",
  "invalid_input",
  "missing_scope",
  "timeout",
  "output_validation",
  "tool_error",
  "internal_error",
]);
export type ToolCallErrorCode = z.infer<typeof ToolCallErrorCode>;

export const ToolRetryPolicy = z.strictObject({
  /**
   * Deadline for one attempt. Absent (the default): none, since many tools wait on purpose (a
   * question to the user, a project manager's answer, an image engine) and keep their own deadline.
   */
  timeoutMs: z.number().int().min(50).max(300_000).optional(),
  maxRetries: z.number().int().min(0).max(3).default(0),
  backoffMs: z.number().int().min(0).max(10_000).default(250),
  retryOnTimeout: z.boolean().default(false),
});
export type ToolRetryPolicy = z.infer<typeof ToolRetryPolicy>;

export const ToolTelemetrySample = z.strictObject({
  tool: z.string().min(1),
  durationMs: z.number().min(0),
  ok: z.boolean(),
  errorCode: ToolCallErrorCode,
  attempts: z.number().int().min(1),
  timestamp: Timestamp,
});
export type ToolTelemetrySample = z.infer<typeof ToolTelemetrySample>;

export const ToolMetricsRow = z.strictObject({
  tool: z.string().min(1),
  totalCalls: z.number().int().min(0),
  successCalls: z.number().int().min(0),
  failedCalls: z.number().int().min(0),
  timeoutCalls: z.number().int().min(0),
  outputValidationFailures: z.number().int().min(0),
  failureRate: z.number().min(0).max(1),
  avgLatencyMs: z.number().min(0),
  p95LatencyMs: z.number().min(0),
  maxLatencyMs: z.number().min(0),
  errorCodes: z.record(z.string(), z.number().int().min(0)),
});
export type ToolMetricsRow = z.infer<typeof ToolMetricsRow>;

export const ToolMetricsSnapshot = z.strictObject({
  totalCalls: z.number().int().min(0),
  failedCalls: z.number().int().min(0),
  overallFailureRate: z.number().min(0).max(1),
  tools: z.array(ToolMetricsRow),
});
export type ToolMetricsSnapshot = z.infer<typeof ToolMetricsSnapshot>;

export const ImmutableCheckpointBoundaries = z.strictObject({
  ownerApprovalsLocked: z.literal(true),
  budgetLedgerLocked: z.literal(true),
  githubStateLocked: z.literal(true),
  securityPoliciesLocked: z.literal(true),
});
export type ImmutableCheckpointBoundaries = z.infer<typeof ImmutableCheckpointBoundaries>;

export const ContextCheckpointDecision = z.strictObject({
  shouldCheckpoint: z.boolean(),
  reason: z.string().min(1),
  contextTokens: z.number().int().min(0),
  contextWindow: z.number().int().min(0),
  utilizationRatio: z.number().min(0),
  thresholdRatio: z.number().min(0.1).max(0.99),
  recommendedAction: z.enum(["none", "compact", "handoff"]),
});
export type ContextCheckpointDecision = z.infer<typeof ContextCheckpointDecision>;

export const ContextCheckpointSnapshot = z.strictObject({
  id: Id,
  projectId: Id,
  sessionId: Id,
  workKey: z.string().min(1),
  createdAt: Timestamp,
  utilizationRatio: z.number().min(0),
  contextTokens: z.number().int().min(0),
  contextWindow: z.number().int().min(0),
  recommendedAction: z.enum(["compact", "handoff"]),
  changedFiles: z.array(z.string()),
  lastTestCommand: z.string().nullable(),
  pendingStep: z.string().nullable(),
  handoffBrief: z.string(),
  metrics: HandoffMetrics,
  refs: z.array(HandoffReportRef),
  immutable: ImmutableCheckpointBoundaries,
});
export type ContextCheckpointSnapshot = z.infer<typeof ContextCheckpointSnapshot>;

export const HygieneFindingKind = z.enum([
  "todo_drift",
  "duplicate_helper",
  "oversized_module",
  "unused_dependency_hint",
]);
export type HygieneFindingKind = z.infer<typeof HygieneFindingKind>;

export const HygieneFinding = z.strictObject({
  file: z.string().min(1),
  kind: HygieneFindingKind,
  severity: z.enum(["low", "medium", "high"]),
  detail: z.string().min(1),
});
export type HygieneFinding = z.infer<typeof HygieneFinding>;

export const HygieneSweepReport = z.strictObject({
  scannedFiles: z.number().int().min(0),
  findings: z.array(HygieneFinding),
  readOnlyAudit: z.literal(true),
  requiresOwnerOrFactoryApproval: z.literal(true),
  summary: z.string(),
});
export type HygieneSweepReport = z.infer<typeof HygieneSweepReport>;
