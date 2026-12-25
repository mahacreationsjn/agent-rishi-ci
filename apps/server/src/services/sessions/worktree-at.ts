import type { Session } from "@agent-rishi/contracts";
import { type RunnerDeps, runnerForSession } from "../runner-port";
import { sessionWorkdir } from "./workdir";

/** The commit a session's folder is at and the files changed there, read by the session's runner. */
export function worktreeReader(deps: RunnerDeps) {
  return async (session: Session): Promise<{ head: string | null; changed: string[] }> => {
    const { head, files } = await runnerForSession(deps, session.id).request(
      { name: "git.status", cwd: sessionWorkdir(session) },
      30_000,
    );
    return { head: head ?? null, changed: files.map((f) => f.path) };
  };
}
