import { ACTIVE_SESSION_STATUSES, type Session } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import { type RunnerDeps, runnerForSession } from "../runner-port";
import { closeHosted } from "../sessions/reconfigure";
import type { SessionRepo } from "../sessions/repo";
import type { ConnectionService } from "./connection-service";

const CHECK_MS = 15_000;

/**
 * Ends the processes that hold an API key they may not use any more: a CLI reads its key once, when
 * its session opens, so removing the grant alone would leave the running turn, and every later one,
 * on it. The session stays: its next message opens it again, with the key it may use then, or says
 * why it can't. Looked at every few seconds, so a grant that ends by itself counts too.
 */
export class StaleKeys {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly deps: RunnerDeps & {
      connections: Pick<ConnectionService, "staleKey">;
      repo: Pick<SessionRepo, "list">;
      log?: (message: string) => void;
    },
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.check(), CHECK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async check(): Promise<void> {
    const working = this.deps.repo
      .list({ status: [...ACTIVE_SESSION_STATUSES] })
      .filter((s: Session) => s.connectionId && s.status !== "queued" && s.status !== "created");
    for (const session of working) {
      if (!this.deps.connections.staleKey(session, true)) continue;
      this.deps.log?.(`session ${session.id}: its connection's key was withdrawn; closing it`);
      await closeHosted(runnerForSession(this.deps, session.id), session.id).catch((e: unknown) =>
        this.deps.log?.(`session ${session.id}: closing it: ${errorMessage(e)}`),
      );
    }
  }
}
