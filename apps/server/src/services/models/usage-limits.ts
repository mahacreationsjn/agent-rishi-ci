import {
  type AgentEventOf,
  connectionSource,
  type ModelSource,
  type RawEventEnvelope,
  type Session,
  signInSource,
} from "@agent-rishi/contracts";

/**
 * Usage limits as sessions meet them, by source (`docs/foundation.md` §6, F8b): a turn that
 * fails at its usage limit marks where it ran — a CLI's own sign-in or one connection — as
 * limited until the reset it gave, or for an hour when it gave none. Routing passes a limited
 * source over, so two connections on one CLI, or a connection and that CLI's own sign-in, are
 * judged apart. Kept in memory: after a restart the next limit is met again (a CLI's own usage
 * windows still count, through provider availability).
 */

/** A limit without a reset time keeps its source out for this long. */
export const UNKNOWN_LIMIT_MS = 60 * 60_000;
/** A limit is taken as reset this long after the time it gave, as role switches wait. */
export const LIMIT_MARGIN_MS = 60_000;

export interface SourceLimit {
  /** When it resets, as the provider said; null: it didn't say. */
  until: string | null;
  /** Until when it counts: the reset plus a margin, or an hour from when it was met. */
  holdsUntil: number;
}

/** Where a session runs, as routing names it. */
export function sessionSource(session: Pick<Session, "provider" | "connectionId">): ModelSource {
  return session.connectionId
    ? connectionSource(session.connectionId)
    : signInSource(session.provider);
}

const LONGEST_LIMIT_MS = 8 * 24 * 60 * 60_000;

export class UsageLimits {
  private readonly limits = new Map<string, SourceLimit>();

  constructor(
    private readonly deps: {
      now?: () => number;
      session: (id: string) => Pick<Session, "provider" | "connectionId"> | undefined;
    },
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * A source met its usage limit now, resetting at `retryAt` when known. A known reset
   * replaces what was held; one without a reset keeps a limit already held.
   */
  record(source: string, retryAt: string | null): void {
    const now = this.now();
    // No plan's window is longer than a week: a later reset is a wrong report.
    const at = retryAt ? Math.min(Date.parse(retryAt), now + LONGEST_LIMIT_MS) : Number.NaN;
    if (Number.isFinite(at) && at + LIMIT_MARGIN_MS > now) {
      this.limits.set(source, {
        until: new Date(at).toISOString(),
        holdsUntil: at + LIMIT_MARGIN_MS,
      });
      return;
    }
    if (this.limited(source)) return;
    this.limits.set(source, { until: null, holdsUntil: now + UNKNOWN_LIMIT_MS });
  }

  /** The source's limit while it holds, else null. */
  limited(source: string): SourceLimit | null {
    const limit = this.limits.get(source);
    if (!limit) return null;
    if (limit.holdsUntil <= this.now()) {
      this.limits.delete(source);
      return null;
    }
    return limit;
  }

  /** Record the usage limits sessions' turns fail at, whatever their role. */
  onEvents(events: readonly RawEventEnvelope[]): void {
    for (const e of events) {
      if (e.type !== "agent.turn.failed" || !e.sessionId) continue;
      const event = e.payload as AgentEventOf<"turn.failed">;
      // Only the home runner's word counts for what all sessions share.
      if (event.error.kind !== "usage_limit" || event.error.untrustedRunner) continue;
      const session = this.deps.session(e.sessionId);
      if (session) this.record(sessionSource(session), event.error.retryAt ?? null);
    }
  }
}
