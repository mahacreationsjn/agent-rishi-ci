import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RunnerLock } from "@agent-rishi/contracts";
import { isAlive } from "../process/tree";

export type RunnerLockState = "running" | "stopped" | "stale" | "invalid";

export interface RunnerStatusReport {
  status: RunnerLockState;
  home: string;
  lockFile: string;
  pid: number | null;
  port: number | null;
  runnerId: string | null;
  reason: string | null;
}

export interface RunnerStatusOptions {
  home: string;
  probeHealth?: (lock: RunnerLock) => Promise<boolean>;
  isPidAlive?: (pid: number) => boolean;
}

async function defaultProbeHealth(lock: RunnerLock): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${lock.port}/health`, {
      headers: { authorization: `Bearer ${lock.token}` },
      signal: AbortSignal.timeout(2_500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Inspect `<home>/runner/runner.json` and the runner process/health endpoint without
 * starting a runner or exposing `lock.token`.
 */
export async function getRunnerStatus(opts: RunnerStatusOptions): Promise<RunnerStatusReport> {
  const lockFile = join(opts.home, "runner", "runner.json");
  if (!existsSync(lockFile)) {
    return {
      status: "stopped",
      home: opts.home,
      lockFile,
      pid: null,
      port: null,
      runnerId: null,
      reason: "Runner lock file does not exist.",
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(lockFile, "utf8"));
  } catch {
    return {
      status: "invalid",
      home: opts.home,
      lockFile,
      pid: null,
      port: null,
      runnerId: null,
      reason: "Runner lock file contains invalid JSON.",
    };
  }

  const parsed = RunnerLock.safeParse(raw);
  if (!parsed.success) {
    return {
      status: "invalid",
      home: opts.home,
      lockFile,
      pid: null,
      port: null,
      runnerId: null,
      reason: "Runner lock file does not match RunnerLock schema.",
    };
  }

  const lock = parsed.data;
  const checkPid = opts.isPidAlive ?? isAlive;
  if (!checkPid(lock.pid)) {
    return {
      status: "stale",
      home: opts.home,
      lockFile,
      pid: lock.pid,
      port: lock.port,
      runnerId: lock.runnerId,
      reason: `Runner process ${lock.pid} is not alive.`,
    };
  }

  const probe = opts.probeHealth ?? defaultProbeHealth;
  const healthy = await probe(lock);
  if (!healthy) {
    return {
      status: "stale",
      home: opts.home,
      lockFile,
      pid: lock.pid,
      port: lock.port,
      runnerId: lock.runnerId,
      reason: `Runner pid ${lock.pid} is alive but /health on port ${lock.port} did not answer.`,
    };
  }

  return {
    status: "running",
    home: opts.home,
    lockFile,
    pid: lock.pid,
    port: lock.port,
    runnerId: lock.runnerId,
    reason: null,
  };
}
