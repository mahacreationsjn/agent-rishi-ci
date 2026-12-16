import {
  type CheckResult,
  checkTimeoutMs,
  type OsSandbox,
  type Project,
  type ProjectCheck,
  type Session,
} from "@agent-rishi/contracts";
import type { RunnerPort } from "../runner-port";

/** Added to a check's own timeout before Agent Rishi stops waiting for the runner's answer. */
const RUNNER_MARGIN_MS = 60_000;

export interface RunCheckDeps {
  /** The session's project, for its agent environment setting (`agentCiEnv`). */
  project: (projectId: string) => Project | undefined;
  /** The OS sandbox its checks run in, when the project has one (`agentSandbox`). */
  sandbox?: (project: Project | undefined, runner: RunnerPort) => { sandbox?: OsSandbox };
  /** The runner that hosts the session. */
  runnerOf: (sessionId: string) => RunnerPort;
}

/**
 * Run one of a session's checks (§9 Project checks) in its folder, on its runner. Throws when
 * the runner went away or the folder is gone: then the check didn't run.
 */
export async function runCheck(
  deps: RunCheckDeps,
  session: Session,
  check: ProjectCheck,
): Promise<CheckResult> {
  const project = session.projectId ? deps.project(session.projectId) : undefined;
  const runner = deps.runnerOf(session.id);
  const timeoutMs = checkTimeoutMs(check);
  const r = await runner.request(
    {
      name: "check.run",
      sessionId: session.id,
      cwd: session.cwd,
      command: check.command,
      timeoutMs,
      ...(project?.agentCiEnv === false ? { ciEnv: false } : {}),
      ...deps.sandbox?.(project, runner),
    },
    timeoutMs + RUNNER_MARGIN_MS,
  );
  const failed = r.exitCode === 0 ? "passed" : "failed";
  return {
    command: check.command,
    status: r.cancelled ? "cancelled" : r.timedOut ? "timed_out" : failed,
    exitCode: r.exitCode,
    durationMs: r.durationMs,
    ...(r.output ? { output: r.output } : {}),
    ...(r.truncated ? { truncated: true } : {}),
  };
}
