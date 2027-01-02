import type {
  OsSandbox,
  Project,
  RelatedTestRunnerId,
  RunnerCommandResult,
  Session,
} from "@agent-rishi/contracts";
import type { RunnerPort } from "../runner-port";

/** Added to timeouts before the server stops waiting for the runner's answer. */
const RUNNER_MARGIN_MS = 60_000;

export interface RelatedTestsPort {
  /** Discover related test files for `changedFiles` in the session's folder, on its runner. */
  discover(
    session: Session,
    changedFiles: string[],
    timeoutMs: number,
  ): Promise<RunnerCommandResult<"tests.related.discover">>;
  /** Run the discovered related test files in the session's folder, on its runner. */
  run(
    session: Session,
    runner: RelatedTestRunnerId,
    files: string[],
    timeoutMs: number,
  ): Promise<RunnerCommandResult<"tests.related.run">>;
}

export interface RunRelatedTestsDeps {
  project: (projectId: string) => Project | undefined;
  sandbox?: (project: Project | undefined, runner: RunnerPort) => { sandbox?: OsSandbox };
  runnerOf: (sessionId: string) => RunnerPort;
}

/** Runner-backed `RelatedTestsPort` sending `tests.related.*` to the session's runner. */
export function relatedTestsRunner(deps: RunRelatedTestsDeps): RelatedTestsPort {
  return {
    async discover(session, changedFiles, timeoutMs) {
      const project = session.projectId ? deps.project(session.projectId) : undefined;
      const runner = deps.runnerOf(session.id);
      return runner.request(
        {
          name: "tests.related.discover",
          sessionId: session.id,
          cwd: session.cwd,
          changedFiles,
          timeoutMs,
          ...(project?.agentCiEnv === false ? { ciEnv: false } : {}),
          ...deps.sandbox?.(project, runner),
        },
        timeoutMs + RUNNER_MARGIN_MS,
      );
    },
    async run(session, runnerId, files, timeoutMs) {
      const project = session.projectId ? deps.project(session.projectId) : undefined;
      const runner = deps.runnerOf(session.id);
      return runner.request(
        {
          name: "tests.related.run",
          sessionId: session.id,
          cwd: session.cwd,
          runner: runnerId,
          files,
          timeoutMs,
          ...(project?.agentCiEnv === false ? { ciEnv: false } : {}),
          ...deps.sandbox?.(project, runner),
        },
        timeoutMs + RUNNER_MARGIN_MS,
      );
    },
  };
}
