import {
  CHECK_OUTPUT_LIMIT,
  RELATED_TESTS_STDOUT_LIMIT,
  type RunnerCommandOf,
  type RunnerCommandResult,
} from "@agent-rishi/contracts";
import type { ProcessSupervisor } from "../process/supervisor";
import {
  adapterById,
  detectRelatedTestAdapter,
  jestAdapter,
  normalizeRepoFiles,
  type ProcessInvocation,
  RELATED_TEST_ADAPTERS,
  type RelatedTestAdapter,
  vitestAdapter,
} from "./related-tests-adapters";

export {
  adapterById,
  detectRelatedTestAdapter,
  jestAdapter,
  normalizeRepoFiles,
  RELATED_TEST_ADAPTERS,
  type RelatedTestAdapter,
  vitestAdapter,
};

/** Max file paths returned from discovery (keeps IPC payloads bounded; `total` stays exact). */
const MAX_RETURNED_FILES = 2_000;
/** Max combined arg length per batch so Windows CreateProcess limits are never hit. */
const MAX_BATCH_CHARS = 16_000;
/** Short error text cap returned when discovery fails. */
const ERROR_LIMIT = 800;

function batchPaths(files: readonly string[], maxChars = MAX_BATCH_CHARS): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let len = 0;
  for (const f of files) {
    const add = f.length + 1;
    if (current.length > 0 && len + add > maxChars) {
      batches.push(current);
      current = [];
      len = 0;
    }
    current.push(f);
    len += add;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function appendBounded(current: string, chunk: string, limit: number): string {
  const next = current + chunk;
  return next.length > limit ? next.slice(next.length - limit) : next;
}

function shortError(text: string): string {
  const cleaned = text.trim();
  return cleaned.length > ERROR_LIMIT ? `…${cleaned.slice(-(ERROR_LIMIT - 1))}` : cleaned;
}

export async function discoverRelatedTests(
  supervisor: ProcessSupervisor,
  cmd: RunnerCommandOf<"tests.related.discover">,
  opts: { env: NodeJS.ProcessEnv; home?: string; signal: AbortSignal },
): Promise<RunnerCommandResult<"tests.related.discover">> {
  const started = Date.now();
  const adapter = detectRelatedTestAdapter(cmd.cwd);
  if (!adapter) {
    return {
      runner: null,
      files: [],
      total: 0,
      truncated: false,
      timedOut: false,
      cancelled: false,
      durationMs: Date.now() - started,
    };
  }
  const changed = normalizeRepoFiles(cmd.cwd, cmd.changedFiles);
  if (changed.length === 0) {
    return {
      runner: adapter.id,
      files: [],
      total: 0,
      truncated: false,
      timedOut: false,
      cancelled: false,
      durationMs: Date.now() - started,
    };
  }
  const batches = adapter.id === "vitest" ? [changed] : batchPaths(changed);
  const discovered = new Set<string>();
  const ciEnv: Record<string, string> = cmd.ciEnv === false ? {} : { CI: opts.env.CI || "true" };
  const deadline = started + cmd.timeoutMs;
  const fail = (extra: Partial<RunnerCommandResult<"tests.related.discover">>) => ({
    runner: adapter.id,
    files: [],
    total: 0,
    truncated: false,
    timedOut: false,
    cancelled: false,
    durationMs: Date.now() - started,
    ...extra,
  });
  for (const batch of batches) {
    const remaining = Math.max(1, deadline - Date.now());
    let plan: ProcessInvocation;
    try {
      plan = adapter.discoverPlan(cmd.cwd, batch);
    } catch (error) {
      return fail({ error: shortError(error instanceof Error ? error.message : String(error)) });
    }
    let stdout = "";
    let stderr = "";
    const result = await supervisor.runCommand(plan.file, plan.args, {
      cwd: cmd.cwd,
      timeoutMs: remaining,
      env: ciEnv,
      ...(plan.stdin !== undefined ? { stdin: plan.stdin } : {}),
      label: `related tests discover (${adapter.id})`,
      ...(cmd.sandbox
        ? { sandbox: { ...cmd.sandbox, cwd: cmd.cwd, agentRishiHome: opts.home } }
        : {}),
      signal: opts.signal,
      endTree: true,
      onStdout: (chunk) => {
        stdout = appendBounded(stdout, chunk, RELATED_TESTS_STDOUT_LIMIT);
      },
      onStderr: (chunk) => {
        stderr = appendBounded(stderr, chunk, CHECK_OUTPUT_LIMIT);
      },
    });
    if (result.cancelled) return fail({ cancelled: true });
    if (result.timedOut) return fail({ timedOut: true });
    if (result.exitCode !== 0) {
      return fail({ error: shortError(stderr || stdout || `exit ${result.exitCode ?? "?"}`) });
    }
    const parsed = adapter.parseDiscovered(stdout, cmd.cwd);
    if (parsed === null) {
      return fail({ error: shortError(stderr || stdout || "Could not parse related test list") });
    }
    for (const f of parsed) discovered.add(f);
  }
  const all = [...discovered].sort();
  const files = all.slice(0, MAX_RETURNED_FILES);
  return {
    runner: adapter.id,
    files,
    total: all.length,
    truncated: all.length > files.length,
    timedOut: false,
    cancelled: false,
    durationMs: Date.now() - started,
  };
}

export async function runRelatedTests(
  supervisor: ProcessSupervisor,
  cmd: RunnerCommandOf<"tests.related.run">,
  opts: { env: NodeJS.ProcessEnv; home?: string; signal: AbortSignal },
): Promise<RunnerCommandResult<"tests.related.run">> {
  const started = Date.now();
  const adapter = adapterById(cmd.runner);
  const files = normalizeRepoFiles(cmd.cwd, cmd.files);
  if (files.length === 0) {
    return {
      exitCode: 0,
      timedOut: false,
      cancelled: false,
      durationMs: Date.now() - started,
      output: "",
      truncated: false,
    };
  }
  const ciEnv: Record<string, string> = cmd.ciEnv === false ? {} : { CI: opts.env.CI || "true" };
  const deadline = started + cmd.timeoutMs;
  let output = "";
  let total = 0;
  let exitCode: number | null = 0;
  let timedOut = false;
  let cancelled = false;
  for (const batch of batchPaths(files)) {
    const remaining = Math.max(1, deadline - Date.now());
    let plan: ProcessInvocation;
    try {
      plan = adapter.runPlan(cmd.cwd, batch);
    } catch (error) {
      const msg = `${error instanceof Error ? error.message : String(error)}\n`;
      total += msg.length;
      output = (output + msg).slice(1 - CHECK_OUTPUT_LIMIT);
      exitCode = 1;
      break;
    }
    const result = await supervisor.runCommand(plan.file, plan.args, {
      cwd: cmd.cwd,
      timeoutMs: remaining,
      env: ciEnv,
      label: `related tests run (${adapter.id})`,
      ...(cmd.sandbox
        ? { sandbox: { ...cmd.sandbox, cwd: cmd.cwd, agentRishiHome: opts.home } }
        : {}),
      signal: opts.signal,
      endTree: true,
      onOutput: (chunk) => {
        total += chunk.length;
        output = (output + chunk).slice(1 - CHECK_OUTPUT_LIMIT);
      },
    });
    if (result.cancelled) {
      cancelled = true;
      exitCode = null;
      break;
    }
    if (result.timedOut) {
      timedOut = true;
      exitCode = null;
      break;
    }
    if (result.exitCode !== 0) {
      exitCode = result.exitCode;
      break;
    }
  }
  const truncated = total > output.length;
  return {
    exitCode,
    timedOut,
    cancelled,
    durationMs: Date.now() - started,
    output: truncated ? `…${output}` : output,
    truncated,
  };
}
