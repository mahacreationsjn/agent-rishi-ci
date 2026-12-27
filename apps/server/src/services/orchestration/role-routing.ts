import type { Session } from "@agent-rishi/contracts";
import { type RouteCheck, sameChoice } from "../models/routing";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";

/**
 * A role with a routing list (§6) moves down it at a usage limit (`route`, for
 * `RoleLimitSwitch`) and back up once a choice it passed over at a limit can be used again
 * (`routeReset`, for `RoleSessions`), F8b.
 */
export function roleRouting(deps: {
  repo: Pick<SessionRepo, "find">;
  sessions: Pick<SessionService, "routeCheck">;
}) {
  const route = (session: Session): RouteCheck | null =>
    session.role === "agent"
      ? null
      : deps.sessions.routeCheck(session.role, session.projectId, "auto");
  const routeReset = (session: Session): boolean => {
    const started = deps.repo.find(session.id)?.startMeta?.routing;
    const limited = started?.skipped.filter((s) => s.reason === "usage_limit") ?? [];
    if (limited.length === 0) return false;
    const now = route(session);
    if (!now || !("routed" in now)) return false;
    // Back only to a choice it passed over at its limit: a list edited meanwhile waits for
    // the next start, as for any session.
    const winner = now.routed.route.chosen;
    return limited.some((s) => sameChoice(s.choice, winner));
  };
  return { route, routeReset };
}
