import {
  type AgentEventOf,
  agentEventToNewEvent,
  type ErrorInfo,
  type InboxItem,
  PROVIDER_SWITCH_CODE,
  type ProviderSwitchData,
  type QueuedMessage,
  type RawEventEnvelope,
  type Session,
  type UserInput,
} from "@agent-rishi/contracts";
import type { EventStore } from "../../events/store";
import type { SettingsStore } from "../../settings-store";
import { localDateTime } from "../automations/cron";
import { errorMessage } from "../errors";
import type { InboxService } from "../inbox-service";
import { type RouteCheck, sameChoice } from "../models/routing";
import { projectDefaultProvider } from "../projects/project-config";
import type { ProjectService } from "../projects/project-service";
import type { RunnerPort } from "../runner-port";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import {
  afterLimit,
  movesRole,
  pickFallback,
  roleName,
  switchText,
  unusableReason,
} from "./role-fallback";
import type { ReplaceReason } from "./role-replacement";
import type { RoleSessions } from "./role-sessions";

export interface RoleLimitSwitchDeps {
  store: Pick<EventStore, "append">;
  repo: Pick<SessionRepo, "find">;
  roles: Pick<RoleSessions, "fallBack" | "reroute">;
  inbox: Pick<InboxService, "put">;
  projects: Pick<ProjectService, "get">;
  settings: Pick<SettingsStore, "get">;
  /** The home runner: only a provider it loaded can take a role over. */
  runner: Pick<RunnerPort, "providers">;
  /**
   * Ids of the providers that can run new work now (installed and signed in). Without it, or
   * when it fails, every loaded provider counts as ready.
   */
  ready?: () => Promise<string[]>;
  /**
   * Whether the model profile allows the model a role would get on a provider (its own
   * setting there, else the provider's default) for agent work
   * (`docs/foundation.md` §5): only such a provider can take a role over, so a switch never
   * retires a role for one its new session would be refused on. Absent: every provider.
   */
  modelAllowed?: (providerId: string, role: Session["role"]) => boolean;
  /**
   * How the role's next session would be routed now (§6, `SessionService.routeCheck`): null
   * when its routing list is empty, so the provider fallback above applies. A role with a list
   * moves down it instead (F8b).
   */
  route?: (session: Session) => RouteCheck | null;
  /** The user's IANA timezone, for the reset time in the notice. */
  timezone: () => string;
  /** Between tries to leave a session that didn't open (tests). */
  startRefusedWaitMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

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

type Sent = Pick<QueuedMessage, "input" | "from">;
type TurnRef = { threadId: string; turnId: string };
const START_REFUSED_TRIES = 20;

/** The inbox item about a role's provider switch: one per role, replaced by its next switch. */
export function switchInboxId(role: Session["role"], projectId: string | null): string {
  return role === "pm"
    ? `inbox:provider-switch:pm:${projectId}`
    : "inbox:provider-switch:orchestrator";
}

/**
 * "Switch provider automatically when a limit is hit" (§8.1, `settings.providers
 * .autoSwitchOnLimit`, on by default). When the root turn of the orchestrator's or a PM's
 * session fails as `usage_limit`, or for what only the user can put right there (`movesRole`:
 * signed out, a CLI too old, a model the account can't use), the role moves to a fallback provider (`pickFallback`) through
 * the same replace step as a provider move (`RoleSessions.fallBack`), and the message of the
 * failed turn is sent again on the new session. The switch is told in the role's chat (a
 * `provider_switch` notice in the failed turn and in the new session's first turn) and in the
 * inbox, so the status digest lists it. Going back once the limit has reset is `RoleSessions`'
 * own check on the role's next use; its notice comes from here too (`moved`).
 *
 * With no provider to take over, nothing is switched: the turn stays failed as before, with a
 * notice saying why. Agent sessions are never moved.
 */
export class RoleLimitSwitch {
  /** The last message sent to each role session, to send again if its turn hits a limit. */
  private readonly lastSent = new Map<string, Sent>();
  /** Notices for a new role session, shown in its first turn. */
  private readonly pending = new Map<string, { data: ProviderSwitchData; message: string }>();
  /** The limit a switch under way acts on, by the session that hit it. */
  private readonly hits = new Map<
    string,
    { retryAt: string | null; at: TurnRef | null; why: string | null }
  >();
  /** Sessions being left because their provider refused to open them. */
  private readonly refused = new Set<string>();
  private work: Promise<void> = Promise.resolve();

  constructor(private readonly deps: RoleLimitSwitchDeps) {}

  /** A message is on its way to a role session (before the digest is added to it). */
  sending(session: Session, input: UserInput, from: QueuedMessage["from"]): void {
    if (session.role !== "agent") this.lastSent.set(session.id, { input, from });
  }

  onEvents(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (!e.sessionId) continue;
      if (e.type === "session.updated") {
        this.startRefused(e.sessionId);
      } else if (e.type === "agent.turn.started") {
        const event = e.payload as AgentEventOf<"turn.started">;
        const waiting = this.pending.get(e.sessionId);
        if (!waiting) continue;
        this.pending.delete(e.sessionId);
        this.notice(e.sessionId, event, waiting.data, waiting.message);
      } else if (e.type === "agent.turn.failed") {
        const event = e.payload as AgentEventOf<"turn.failed">;
        const session = this.deps.repo.find(e.sessionId)?.session;
        if (!session || session.role === "agent" || session.archivedAt) continue;
        if (session.rootThreadId && session.rootThreadId !== event.threadId) continue;
        if (!movesRole(event.error)) continue;
        if (!this.deps.settings.get().providers.autoSwitchOnLimit) continue;
        this.work = this.work
          .then(async () => {
            const at = { threadId: event.threadId, turnId: event.turnId };
            await this.switch(session, event.error, at);
          })
          .catch((error) => this.deps.log?.(`provider switch: ${errorMessage(error)}`));
      }
    }
  }

  /**
   * A role's session its provider refused to open (`Session.startError`: signed out, too old),
   * on the role's own provider or on a fallback: the next one takes over. Its messages wait in
   * its queue and move along, so nothing is sent again.
   */
  private startRefused(sessionId: string): void {
    const session = this.deps.repo.find(sessionId)?.session;
    if (!session || session.role === "agent" || session.archivedAt) return;
    const error = session.startError;
    if (session.status !== "failed" || !error || !movesRole(error)) return;
    if (this.refused.has(sessionId) || !this.deps.settings.get().providers.autoSwitchOnLimit) {
      return;
    }
    this.refused.add(sessionId);
    this.work = this.work
      .then(() => this.leaveRefused(sessionId, error))
      .catch((failed) => this.deps.log?.(`provider switch: ${errorMessage(failed)}`))
      .finally(() => this.refused.delete(sessionId));
  }

  private async leaveRefused(sessionId: string, error: ErrorInfo): Promise<void> {
    // The message that opened it may still be on its way back to the queue.
    for (let tries = 0; tries < START_REFUSED_TRIES; tries++) {
      const session = this.deps.repo.find(sessionId)?.session;
      if (!session || session.archivedAt || session.status !== "failed") return;
      if (await this.switch(session, error, null)) return;
      await new Promise((resolve) => setTimeout(resolve, this.deps.startRefusedWaitMs ?? 300));
    }
  }

  /** Resolves once the switches started so far are done (tests). */
  idle(): Promise<void> {
    return this.work;
  }

  /** `at`: the turn that failed; null when the session didn't open. True once it is settled. */
  private async switch(session: Session, error: ErrorInfo, at: TurnRef | null): Promise<boolean> {
    const retryAt = error.retryAt ?? null;
    const why = unusableReason(error);
    const route = this.deps.route?.(session) ?? null;
    if (route) {
      if (!why && at) await this.reroute(session, route, retryAt, at);
      return true;
    }
    const now = this.deps.now?.() ?? Date.now();
    const earlier = this.deps.repo.find(session.id)?.startMeta?.fallback ?? null;
    const fallback = afterLimit(earlier, session.provider, retryAt, now);
    const settings = this.deps.settings.get().providers;
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    const to = pickFallback({
      preferred: [
        settings[session.role].provider,
        project && projectDefaultProvider(project),
        settings.agent.provider,
      ],
      providers: this.deps.runner
        .providers()
        .filter((p) => this.deps.modelAllowed?.(p.id, session.role) ?? true),
      ready: await this.readyProviders(),
      limited: fallback.limited,
      now,
    });
    if (!to) {
      const data = { reason: "no_fallback", from: session.provider, to: null, retryAt } as const;
      if (at) this.notice(session.id, at, data, this.text(data, why));
      return true;
    }
    this.hits.set(session.id, { retryAt, at, why });
    try {
      // A session that didn't open never got its message: it is still in the queue.
      const first = at ? this.lastSent.get(session.id) : undefined;
      const created = await this.deps.roles.fallBack(session, { provider: to, fallback, first });
      if (created) this.lastSent.delete(session.id);
      return Boolean(created);
    } finally {
      this.hits.delete(session.id);
    }
  }

  /**
   * A role with a routing list (§6) at its usage limit: its next start passes the limited
   * choice over (`UsageLimits` has it by now), so it moves to the next usable one; with none,
   * nothing moves and the notice says why each was passed over.
   */
  private async reroute(
    session: Session,
    route: RouteCheck,
    retryAt: string | null,
    at: TurnRef,
  ): Promise<void> {
    const was = this.chosen(session);
    const same =
      "routed" in route &&
      (was
        ? sameChoice(was, route.routed.route.chosen)
        : session.provider === route.routed.target.provider &&
          (session.connectionId ?? null) === route.routed.target.connectionId);
    if ("refused" in route || same) {
      const data = { reason: "no_fallback", from: session.provider, to: null, retryAt } as const;
      const until = retryAt
        ? ` (until ${localDateTime(new Date(retryAt), this.deps.timezone())})`
        : "";
      const why = "refused" in route ? ` ${route.refused}` : "";
      const message = `${this.where(session)} hit its usage limit${until} and no other routing choice can take over, so nothing was switched.${why}`;
      this.notice(session.id, at, data, message);
      return;
    }
    this.hits.set(session.id, { retryAt, at, why: null });
    try {
      const created = await this.deps.roles.reroute(session, this.lastSent.get(session.id));
      if (created) this.lastSent.delete(session.id);
    } finally {
      this.hits.delete(session.id);
    }
  }

  /** The routing choice a session started on, if its start was routed. */
  private chosen(session: Session) {
    return this.deps.repo.find(session.id)?.startMeta?.routing?.chosen;
  }

  /** How people name where a session runs: its routing choice, else its CLI. */
  private where(session: Session): string {
    const chosen = this.chosen(session);
    if (!chosen) return this.name(session.provider);
    return `${chosen.label}${chosen.model ? ` (${chosen.model})` : ""}`;
  }

  private async readyProviders(): Promise<Set<string> | null> {
    try {
      return this.deps.ready ? new Set(await this.deps.ready()) : null;
    } catch (error) {
      this.deps.log?.(`provider switch: ${errorMessage(error)}`);
      return null;
    }
  }

  /**
   * A role's session was replaced (`RoleSessions.onMoved`): tell the user when it was a switch
   * at a usage limit, or the way back after its reset. A move by setting or a fresh start is the
   * user's own doing and needs no notice.
   */
  moved(from: Session, to: Session, why: ReplaceReason): void {
    if (why !== "limit" && why !== "reset") return;
    // The same CLI on another connection or model is a move too (a routing list's next choice).
    const [was, now] = [this.chosen(from), this.chosen(to)];
    const same =
      was && now
        ? sameChoice(was, now)
        : from.provider === to.provider &&
          (from.connectionId ?? null) === (to.connectionId ?? null);
    if (same) return;
    const hit = this.hits.get(from.id);
    const data: ProviderSwitchData = {
      reason: why === "reset" ? "limit_reset" : hit?.why ? "unusable" : "usage_limit",
      from: from.provider,
      to: to.provider,
      retryAt: why === "limit" ? (hit?.retryAt ?? null) : null,
    };
    const home = this.deps.repo.find(from.id)?.startMeta?.fallback?.home;
    const message = switchText(
      data,
      {
        from: this.where(from),
        to: this.where(to),
        home: home ? this.name(home) : undefined,
      },
      this.deps.timezone(),
      hit?.why,
    );
    // In the chat that hit the limit (now archived), and in the new one once its turn starts.
    if (why === "limit" && hit?.at) this.notice(from.id, hit.at, data, message);
    this.pending.set(to.id, { data, message });
    this.deps.inbox.put(this.inboxItem(to, message));
  }

  private name(provider: string): string {
    return this.deps.runner.providers().find((p) => p.id === provider)?.displayName ?? provider;
  }

  private text(data: ProviderSwitchData, why: string | null): string {
    const names = { from: this.name(data.from), to: data.to ? this.name(data.to) : "" };
    return switchText(data, names, this.deps.timezone(), why);
  }

  private inboxItem(to: Session, message: string): InboxItem {
    const now = new Date(this.deps.now?.() ?? Date.now()).toISOString();
    const project = to.projectId ? this.deps.projects.get(to.projectId) : null;
    const who = project ? `${roleName("pm")} of ${project.name}` : roleName("orchestrator");
    return {
      id: switchInboxId(to.role, to.projectId),
      kind: "message",
      status: "open",
      priority: "normal",
      notify: "failure",
      title: `${who} now runs on ${this.where(to)}`,
      body: message,
      projectId: to.projectId,
      sessionId: to.id,
      threadId: null,
      itemId: null,
      requestId: null,
      issue: null,
      pr: null,
      automationRunId: null,
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
      resolution: null,
    };
  }

  private notice(sessionId: string, at: TurnRef, data: ProviderSwitchData, message: string): void {
    this.deps.store.append([
      agentEventToNewEvent(sessionId, {
        type: "item.completed",
        threadId: at.threadId,
        turnId: at.turnId,
        item: {
          id: `provider-switch-${at.turnId}`,
          kind: "notice",
          status: "completed",
          level: data.reason === "no_fallback" ? "warning" : "info",
          code: PROVIDER_SWITCH_CODE,
          message,
          data,
        },
      }),
    ]);
  }
}
