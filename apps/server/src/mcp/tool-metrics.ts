import {
  type ToolCallErrorCode,
  type ToolMetricsRow,
  type ToolMetricsSnapshot,
  ToolRetryPolicy as ToolRetryPolicySchema,
  type ToolTelemetrySample,
} from "@agent-rishi/contracts";
import type { z } from "zod";
import { ServiceError } from "../services/errors";
import { ToolError, ToolOutput, ToolTimeoutError } from "./define";

/**
 * Phase M6 tool reliability utilities:
 * - Rolling per-tool latency, timeout, output-validation, and failure-rate telemetry.
 * - Timeout + bounded retry execution wrapper for `ToolRegistry.call()`.
 * - Typed `outputSchema` runtime verification.
 */

const MAX_LATENCY_WINDOW = 200;

interface ToolBucket {
  totalCalls: number;
  successCalls: number;
  failedCalls: number;
  timeoutCalls: number;
  outputValidationFailures: number;
  totalLatencyMs: number;
  maxLatencyMs: number;
  latencies: number[];
  errorCodes: Record<string, number>;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function p95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return round2(sorted[idx] ?? 0);
}

/** Tracks per-tool execution latency, error codes, timeouts, and failure rates in memory. */
export class ToolMetricsTracker {
  private readonly buckets = new Map<string, ToolBucket>();

  record(sample: ToolTelemetrySample): void {
    const existing = this.buckets.get(sample.tool) ?? {
      totalCalls: 0,
      successCalls: 0,
      failedCalls: 0,
      timeoutCalls: 0,
      outputValidationFailures: 0,
      totalLatencyMs: 0,
      maxLatencyMs: 0,
      latencies: [],
      errorCodes: {},
    };

    existing.totalCalls++;
    if (sample.ok) existing.successCalls++;
    else existing.failedCalls++;
    if (sample.errorCode === "timeout") existing.timeoutCalls++;
    if (sample.errorCode === "output_validation") existing.outputValidationFailures++;

    const duration = Math.max(0, sample.durationMs);
    existing.totalLatencyMs += duration;
    if (duration > existing.maxLatencyMs) existing.maxLatencyMs = duration;
    existing.latencies.push(duration);
    if (existing.latencies.length > MAX_LATENCY_WINDOW) existing.latencies.shift();

    if (sample.errorCode !== "none") {
      existing.errorCodes[sample.errorCode] = (existing.errorCodes[sample.errorCode] ?? 0) + 1;
    }

    this.buckets.set(sample.tool, existing);
  }

  snapshot(): ToolMetricsSnapshot {
    const tools: ToolMetricsRow[] = [];
    let totalCalls = 0;
    let failedCalls = 0;

    for (const [tool, b] of [...this.buckets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      totalCalls += b.totalCalls;
      failedCalls += b.failedCalls;
      tools.push({
        tool,
        totalCalls: b.totalCalls,
        successCalls: b.successCalls,
        failedCalls: b.failedCalls,
        timeoutCalls: b.timeoutCalls,
        outputValidationFailures: b.outputValidationFailures,
        failureRate: b.totalCalls > 0 ? round4(b.failedCalls / b.totalCalls) : 0,
        avgLatencyMs: b.totalCalls > 0 ? round2(b.totalLatencyMs / b.totalCalls) : 0,
        p95LatencyMs: p95(b.latencies),
        maxLatencyMs: round2(b.maxLatencyMs),
        errorCodes: { ...b.errorCodes },
      });
    }

    return {
      totalCalls,
      failedCalls,
      overallFailureRate: totalCalls > 0 ? round4(failedCalls / totalCalls) : 0,
      tools,
    };
  }

  reset(): void {
    this.buckets.clear();
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      },
      { once: true },
    );
  });
}

async function runWithTimeout<T>(
  name: string,
  timeoutMs: number | undefined,
  externalSignal: AbortSignal,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  // No deadline: the tool waits as long as it means to, and ends early only with its caller.
  if (timeoutMs === undefined) return fn(externalSignal);
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(externalSignal.reason);
  if (externalSignal.aborted) controller.abort(externalSignal.reason);
  else externalSignal.addEventListener("abort", onExternalAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new ToolTimeoutError(name, timeoutMs));
  }, timeoutMs);

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => {
        reject(timedOut ? new ToolTimeoutError(name, timeoutMs) : new ToolError(`${name} aborted`));
      },
      { once: true },
    );
  });

  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    clearTimeout(timer);
    externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * Execute a tool handler under its own timeout (none unless `policy.timeoutMs` is set) and bounded
 * retry policy. Domain errors (`ToolError`,
 * `ServiceError`) are never retried; timeouts retry only when `policy.retryOnTimeout` is true.
 */
export async function executeWithPolicy<T>(
  name: string,
  externalSignal: AbortSignal,
  policyInput: Partial<z.input<typeof ToolRetryPolicySchema>> | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<{ value: T; attempts: number }> {
  const policy = ToolRetryPolicySchema.parse(policyInput ?? {});
  const maxAttempts = 1 + policy.maxRetries;
  let attempts = 0;

  while (attempts < maxAttempts) {
    attempts++;
    try {
      const value = await runWithTimeout(name, policy.timeoutMs, externalSignal, fn);
      return { value, attempts };
    } catch (error) {
      if (externalSignal.aborted) throw error;
      const isTimeout = error instanceof ToolTimeoutError;
      const retryable = isTimeout
        ? policy.retryOnTimeout
        : !(error instanceof ToolError || error instanceof ServiceError);
      if (!retryable || attempts >= maxAttempts) throw error;
      await delay(policy.backoffMs * 2 ** (attempts - 1), externalSignal);
    }
  }
  throw new Error(`${name} exhausted retry attempts`);
}

/**
 * Validate tool handler output against `outputSchema` when declared and `strictOutput !== false`.
 */
export function validateToolOutput(
  name: string,
  rawOutput: unknown,
  outputSchema: z.ZodType | undefined,
  strictOutput = true,
): { ok: true; value: unknown } | { ok: false; errorCode: ToolCallErrorCode; message: string } {
  if (!outputSchema || !strictOutput || rawOutput instanceof ToolOutput) {
    return { ok: true, value: rawOutput };
  }
  let candidate = rawOutput;
  if (typeof rawOutput === "string") {
    try {
      candidate = JSON.parse(rawOutput);
    } catch {
      // Non-JSON string checked directly against Zod schema (supports z.string() outputs too).
      candidate = rawOutput;
    }
  }
  const checked = outputSchema.safeParse(candidate);
  if (!checked.success) {
    return {
      ok: false,
      errorCode: "output_validation",
      message: `${name} returned output violating schema: ${checked.error.issues.map((i) => i.message).join("; ")}`,
    };
  }
  return { ok: true, value: rawOutput instanceof Object ? checked.data : rawOutput };
}
