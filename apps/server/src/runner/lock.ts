import { RunnerLock } from "@agent-rishi/contracts";
import { provesLock } from "@agent-rishi/providers";
import { readJsonFile } from "../json-file";

/** True when a process with this pid exists (EPERM still means it exists). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Read the runner lock file; `undefined` when missing, invalid, or its process is gone. */
export function readLiveRunnerLock(file: string): RunnerLock | undefined {
  const parsed = RunnerLock.safeParse(readJsonFile(file));
  if (!parsed.success) return undefined;
  return isProcessAlive(parsed.data.pid) ? parsed.data : undefined;
}

/**
 * Stronger liveness check: the runner proves that it has the lock's token (`provesLock`), without
 * being told it. A pid that exists but doesn't answer is a stale lock (crash plus pid reuse) or a
 * hung runner.
 */
export function probeRunnerLock(
  lock: RunnerLock,
  timeoutMs = 3_000,
  /** Cancels the probe early (it then counts as not answering). */
  signal?: AbortSignal,
): Promise<boolean> {
  return provesLock(lock, timeoutMs, signal);
}
