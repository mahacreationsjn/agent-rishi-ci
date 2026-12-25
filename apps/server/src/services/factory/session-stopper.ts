import { ACTIVE_SESSION_STATUSES, type Session } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import type { SessionService } from "../sessions/session-service";

/** Statuses of sessions the kill switch stops: working ones, and those between turns. */
const LIVE_STATUSES = new Set([...ACTIVE_SESSION_STATUSES, "idle", "interrupted"]);

/** Stops factory sessions, and remembers those a stop didn't reach. */
export class SessionStopper {
  /** Sessions a stop didn't reach, by project: tried again while the kill switch is on. */
  private readonly unstopped = new Map<string, Set<string>>();

  constructor(
    private readonly sessions: Pick<SessionService, "stop">,
    private readonly log?: (message: string) => void,
  ) {}

  notStopped(projectId: string): string[] {
    return [...(this.unstopped.get(projectId) ?? [])];
  }

  /** Stop the live ones of `which`. Returns the ids that stopped. */
  async stop(projectId: string, which: readonly Session[]): Promise<string[]> {
    const rest = this.unstopped.get(projectId) ?? new Set<string>();
    this.unstopped.set(projectId, rest);
    // One that ended by itself since is no longer waited for.
    for (const s of which) if (!LIVE_STATUSES.has(s.status)) rest.delete(s.id);
    // At once, so one runner that doesn't answer holds up none of the others.
    const stopped = await Promise.all(
      which
        .filter((s) => LIVE_STATUSES.has(s.status))
        .map(async (s) => {
          try {
            // Its tokens go first: an agent the runner can't end has no Agent Rishi tools left.
            await this.sessions.stop(s.id, { revokeFirst: true });
            rest.delete(s.id);
            return [s.id];
          } catch (error) {
            rest.add(s.id);
            this.log?.(`factory: stop ${s.id}: ${errorMessage(error)}`);
            return [];
          }
        }),
    );
    return stopped.flat();
  }
}
