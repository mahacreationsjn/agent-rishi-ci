import { z } from "zod";
import { Timestamp } from "./common";

/** How an MCP tool is retried, and what its calls are counted as (`ToolMetricsSnapshot`). */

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
