import { randomUUID } from "node:crypto";
import {
  type ConflictRecord,
  type InboxItem,
  isActiveSession,
  messageFrom,
  type Notice,
  type Overview,
  type ProjectStatus,
  type QueueSender,
  type RawEventEnvelope,
  type RoleMessageResponse,
  type Session,
  type UserInput,
} from "@agent-rishi/contracts";
import type { Db } from "../../db/client";
import type { EventStore } from "../../events/store";
import type { SettingsStore } from "../../settings-store";
import type { ArtifactService } from "../artifacts";
import { isValidTimezone, machineTimezone } from "../automations/cron";
import { errorMessage, ServiceError } from "../errors";
import type { TrustedAuthors } from "../github/review-trust";
import type { InboxService } from "../inbox-service";
import { ChatMemory, type ChatMemoryDeps } from "../memory/chat-memory";
import type { ProjectService } from "../projects/project-service";
import type { RunnerPort } from "../runner-port";
import { inArchivedProject } from "../sessions/archived-project";
import { sessionBudgetTarget } from "../sessions/claims";
import { mayHaveStarted } from "../sessions/input-decorator";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import { type AskOutcome, askMarker, finalAssistantMessage, PmAsks } from "./asks";
import { NoticeCards } from "./cards";
import { ConflictService } from "./conflicts";
import { NoticeDelivery } from "./delivery";
import {
  buildProjectStatus,
  dayAgo,
  renderOverviewDigest,
  renderProjectDigest,
  sharedWork,
} from "./digest";
import { deriveGithubNotices, GITHUB_NOTICE_EVENTS } from "./github-notices";
import {
  fromTheUser,
  type HeldMessage,
  LoopGuard,
  type MessageOrigin,
  turnOriginsIn,
} from "./loop-guard";
import { ProjectNotes } from "./notes";
import {
  deriveNotices,
  formServerOf,
  isRepeatFailure,
  type NoticeDraft,
  NoticeStore,
} from "./notices";
import {
  type AutomationPort,
  type GithubPort,
  UnavailableAutomationPort,
  UnavailableGithubPort,
} from "./ports";
import { Reminders } from "./reminders";
import { RoleLimitSwitch, roleRouting } from "./role-limit-switch";
import { type OrchestrationRole, RoleSessions } from "./role-sessions";
import { ASK_ENDING, relayed, WAKE_TEXT } from "./turn-text";
import { type WakeResult, WakeScheduler, type WakeSchedulerOptions } from "./wake-scheduler";

export interface OrchestrationOptions {
  wake?: WakeSchedulerOptions;
  /** Default `ask_pm` wait (3 minutes). */
  askTimeoutMs?: number;
  /** Waits before waking a role session again after a failed turn (`NoticeDelivery`). */
  failedTurnRetryMs?: number[];
  /** Shortest `schedule_wakeup` wait (default 1 minute). */
  wakeupMinDelayMs?: number;
}

export interface OrchestrationDeps {
  db: Db;
  store: EventStore;
  repo: SessionRepo;
  sessions: SessionService;
  projects: ProjectService;
  inbox: InboxService;
  settings: Pick<SettingsStore, "get">;
  /** The home runner, whose providers the orchestrator and the PMs can run on. */
  runner: Pick<RunnerPort, "isConnected" | "providers">;
  /** Saves the pasted images of a conflicting start before it is recorded. */
  artifacts: Pick<ArtifactService, "externalizeAttachments">;
  github?: GithubPort;
  /** The project's trusted authors, whose PR reviews count without write access. Default: none. */
  trustedAuthors?: TrustedAuthors;
  automation?: AutomationPort;
  /** The user's IANA timezone (the usage settings', else the machine's). Default: the machine's. */
  timezone?: () => string;
  /** Ids of the providers ready for new work (installed, signed in), for a role's fallback. */
  readyProviders?: () => Promise<string[]>;
  /** Whether the model profile allows a provider's default model for agent work (§5). */
  modelAllowed?: (providerId: string, role: Session["role"]) => boolean;
  /** The factory loop of a project, for the status digest (null outside the factory modes). */
  factoryLoop?: (projectId: string) => ProjectStatus["factory"];
  planningRuns?: (projectId: string) => ProjectStatus["planning"];
  teamRuns?: (projectId: string) => ProjectStatus["teams"];
  lessons?: ChatMemoryDeps["lessons"];
  options?: OrchestrationOptions;
  log?: (message: string) => void;
}

/**
 * Orchestration (§8): the orchestrator and PM sessions, the status digest injected on every
 * wake, typed notices batched into debounced wakes with a loop guard, PM <-> orchestrator
 * messaging (`ask_pm` waits for the answer), persisted conflicts and project notes.
 */
export class OrchestrationService {
  readonly roles: RoleSessions;
  readonly notices: NoticeStore;
  readonly conflicts: ConflictService;
  readonly notes: ProjectNotes;
  readonly memory: ChatMemory;
  readonly asks: PmAsks;
  readonly github: GithubPort;
  readonly automation: AutomationPort;
  readonly wakes: WakeScheduler;
  readonly loops: LoopGuard;
  readonly reminders: Reminders;
  private readonly cards: NoticeCards;
  private readonly delivery: NoticeDelivery;
  /** Moves a role to another provider when its own hits its usage limit (§8.1). */
  private readonly limits: RoleLimitSwitch;
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly deps: OrchestrationDeps) {
    const { route, routeReset } = roleRouting(deps);
    this.roles = new RoleSessions({
      ...deps,
      routeReset,
      // An `ask_pm` whose question moved with the queue gets its answer from the new session.
      onMoved: (from, to, why) => {
        this.asks.retarget(from.id, to.id);
        this.limits.moved(from, to, why);
      },
    });
    this.limits = new RoleLimitSwitch({
      ...deps,
      roles: this.roles,
      route,
      ready: deps.readyProviders,
      modelAllowed: deps.modelAllowed,
      timezone: () => this.timezone(),
    });
    this.notices = new NoticeStore(deps.db, deps.store);
    this.cards = new NoticeCards(deps.store);
    this.notes = new ProjectNotes(deps.projects);
    this.memory = new ChatMemory({
      ...deps,
      notes: (projectId) => this.notes.confirmed(projectId),
      lessons: deps.lessons ?? (() => []),
      on: () => deps.settings.get().memory.inConversations,
      inWork: () => deps.settings.get().memory.inAgentWork,
    });
    this.github = deps.github ?? new UnavailableGithubPort();
    this.automation = deps.automation ?? new UnavailableAutomationPort();
    this.conflicts = new ConflictService({
      ...deps,
      onRecorded: (record) => this.onConflict(record),
    });
    this.asks = new PmAsks({
      ...deps,
      session: (id) => deps.repo.find(id)?.session,
      onLateReply: (reply) =>
        this.postToOrchestrator(
          reply.projectId,
          reply.pmSessionId,
          `Answer to your earlier ask_pm question:\n${reply.text}`,
          false,
          `pm.message:ask:${reply.askId}`,
        ),
    });
    this.wakes = new WakeScheduler((key) => this.fire(key), {
      ...deps.options?.wake,
      onSuppressed: (key, until) =>
        deps.log?.(
          `orchestration: loop guard holds wakes for ${key} until ${new Date(until).toISOString()}`,
        ),
      onGaveUp: (key) =>
        deps.log?.(
          `orchestration: ${key} stayed busy; its notices wait for its next message or notice`,
        ),
    });
    this.loops = new LoopGuard({
      wakes: this.wakes,
      notices: this.notices,
      wakePm: (projectId) => this.fire(wakeKey("pm", projectId)),
      turnOrigins: turnOriginsIn(deps.repo),
      options: deps.options?.wake,
      log: deps.log,
    });
    this.delivery = new NoticeDelivery({
      db: deps.db,
      notices: this.notices,
      cards: this.cards,
      wakes: this.wakes,
      digestFor: (session, userLed) => this.digestFor(session, userLed),
      memory: this.memory,
      projectName: (id) => this.projectName(id),
      session: (id) => deps.repo.find(id)?.session,
      projectIds: () => deps.projects.list().flatMap((p) => (p.archivedAt ? [] : [p.id])),
      retryDelaysMs: deps.options?.failedTurnRetryMs,
      log: deps.log,
    });
    const minDelayMs = deps.options?.wakeupMinDelayMs;
    this.reminders = new Reminders({ notices: this.notices, wakes: this.wakes, minDelayMs });
  }

  start(): void {
    this.unsubscribe = this.deps.store.subscribe((events) => this.onEvents(events));
    this.deps.sessions.setInputDecorator((session, input, from) => {
      // Who the turn is from counts once the runner takes it (the loop guard, #137).
      const turn = this.loops.beginTurn(session, from, input);
      this.limits.sending(session, input, from);
      try {
        // The status digest and undelivered notices, fresh at send time (§8.4, `NoticeDelivery`).
        const decorated = this.delivery.decorate(session, input, {
          userLed: fromTheUser(from, input),
          outside: from === "automation",
        });
        return {
          input: decorated.input,
          delivered: () => {
            decorated.delivered?.();
            turn.accepted();
          },
          failed: (error) => {
            decorated.failed?.(error);
            turn.failed(mayHaveStarted(error));
          },
        };
      } catch (error) {
        // Nothing was sent.
        turn.failed(false);
        throw error;
      }
    });
    this.delivery.rearm();
    this.reminders.start();
  }

  stop(): void {
    this.unsubscribe?.();
    this.wakes.dispose();
    this.loops.dispose();
    this.delivery.dispose();
    this.reminders.dispose();
  }

  // ---------------------------------------------------------------- digest

  projectStatus(projectId: string): ProjectStatus {
    const project = this.deps.projects.get(projectId);
    const roleIds = this.roles.roleSessionIds();
    return buildProjectStatus({
      project,
      work: this.deps.repo
        .activeWork(projectId)
        .filter((w) => !(w.sessionId && roleIds.has(w.sessionId))),
      scheduled: this.automation.listScheduledRuns(projectId, 5),
      inbox: this.deps.inbox.list({ projectId }),
      outcomes: this.notices.recent(projectId, ["session.finished", "session.failed"], dayAgo()),
      factory: this.deps.factoryLoop?.(projectId) ?? null,
      planning: this.deps.planningRuns?.(projectId),
      teams: this.deps.teamRuns?.(projectId),
    });
  }

  overview(): Overview {
    const projects = this.deps.projects.list().map((p) => this.projectStatus(p.id));
    const pmMessages = this.notices
      .undelivered("orchestrator", null)
      .flatMap((n) =>
        n.type === "pm.message" && n.data.informational
          ? [{ projectId: n.projectId, text: n.data.text, at: n.createdAt }]
          : [],
      );
    return {
      generatedAt: new Date().toISOString(),
      projects,
      sharedWork: sharedWork(projects),
      pmMessages,
    };
  }

  /** The user's IANA timezone, for the clock times the PM and the orchestrator tell the user. */
  timezone(): string {
    const tz = this.deps.timezone?.();
    return tz && isValidTimezone(tz) ? tz : machineTimezone();
  }

  /** The digest text for a role session's next turn (`userLed`: without what agents wrote). */
  digestFor(session: Session, userLed = false): string {
    const args = [Date.now(), this.timezone(), { summaries: !userLed }] as const;
    return session.role === "pm" && session.projectId
      ? renderProjectDigest(this.projectStatus(session.projectId), ...args)
      : renderOverviewDigest({ ...this.overview(), pmMessages: [] }, ...args);
  }

  // ---------------------------------------------------------------- messaging

  /**
   * Send a message to the orchestrator or a project's PM, creating the session if needed.
   * `from` labels the message in the queue tray when it has to wait for a running turn.
   */
  async sendToRole(
    role: OrchestrationRole,
    projectId: string | null,
    input: UserInput,
    whenBusy: "queue" | "steer" | "reject" = "queue",
    from: QueueSender = "user",
  ): Promise<RoleMessageResponse> {
    const session = await this.roles.ensure(role, projectId);
    const res = await this.deps.sessions.send(session.id, { input, whenBusy }, from);
    return { sessionId: session.id, ...res };
  }

  /**
   * `message_pm`: hand a PM a task without waiting. Past the loop guard's limit (§8.2) the
   * message is held and delivered automatically; the user's own requests are never held.
   */
  async messagePm(
    projectId: string,
    text: string,
    origin: MessageOrigin,
  ): Promise<RoleMessageResponse | HeldMessage> {
    const forUser = this.loops.humanLed(origin);
    await this.roles.ensure("pm", projectId);
    if (!this.loops.mayDeliver(projectId, forUser)) {
      return { status: "held", until: this.loops.hold(projectId, origin.sessionId, text) };
    }
    return this.sendToRole(
      "pm",
      projectId,
      relayed(messageFrom("orchestrator", text), forUser),
      "queue",
      "orchestrator",
    );
  }

  /**
   * `ask_pm`: ask a PM and wait (up to `timeoutMs`) for the answer. A question the loop guard
   * holds back (§8.2) is answered later, as a message to the orchestrator.
   */
  async askPm(
    projectId: string,
    question: string,
    opts: {
      origin: MessageOrigin;
      timeoutMs?: number;
      signal?: AbortSignal;
      statusProbe?: boolean;
    },
  ): Promise<
    | (AskOutcome & { pmSessionId: string })
    | HeldMessage
    | { status: "budget_held"; pmSessionId: string; reason: string }
  > {
    const forUser = this.loops.humanLed(opts.origin);
    const pm = await this.roles.ensure("pm", projectId);
    const probe = opts.statusProbe === true && !forUser;
    const body = [question, "", ASK_ENDING].join("\n");
    if (probe && this.deps.sessions.hasPendingPmProbe(pm.id, body)) {
      return { status: "pending", pmSessionId: pm.id };
    }
    const askId = randomUUID().slice(0, 8);
    const target = { pmSessionId: pm.id, projectId, fromSessionId: opts.origin.sessionId };
    const type = probe ? "Status probe" : "Question";
    const text = `${type} from the orchestrator ${askMarker(askId)}:\n${body}`;
    if (!this.loops.mayDeliver(projectId, forUser)) {
      this.asks.register(askId, target, { detached: true });
      return { status: "held", until: this.loops.hold(projectId, opts.origin.sessionId, text) };
    }
    this.asks.register(askId, target);
    const answer = this.asks.wait(
      askId,
      opts.timeoutMs ?? this.deps.options?.askTimeoutMs ?? 180_000,
      opts.signal,
      true,
    );
    try {
      const delivery = await this.deps.sessions.send(
        pm.id,
        {
          input: relayed({ text, attachments: [], from: "orchestrator" }, forUser),
          whenBusy: "queue",
        },
        "orchestrator",
      );
      const hold = delivery.heldBy?.[0];
      if (hold) {
        this.asks.detach(askId);
        return { status: "budget_held", pmSessionId: pm.id, reason: hold.reason };
      }
      if (delivery.status === "sent") this.asks.delivered(askId);
      return { ...(await answer), pmSessionId: pm.id };
    } catch (error) {
      this.asks.detach(askId);
      throw error;
    }
  }

  /** `message_orchestrator`: a PM reports; informational messages never wake the orchestrator. */
  messageOrchestrator(
    pm: Session,
    text: string,
    opts: { informational: boolean; replyTo?: string },
  ): "answered" | "queued" | "noted" {
    if (opts.replyTo && this.asks.answer(opts.replyTo, text, pm)) return "answered";
    this.postToOrchestrator(pm.projectId, pm.id, text, opts.informational);
    return opts.informational ? "noted" : "queued";
  }

  /** Record a notice (other services: GitHub checks, automations); wakes its target when asked. */
  notify(draft: NoticeDraft, wake = true): Notice | undefined {
    const created = this.notices.create({ ...draft, wake });
    if (created && wake) this.wakes.request(wakeKey(created.target, created.projectId));
    return created;
  }

  // ---------------------------------------------------------------- internals

  private postToOrchestrator(
    projectId: string | null,
    fromSessionId: string,
    text: string,
    informational: boolean,
    id = `pm.message:${randomUUID()}`,
  ): boolean {
    const name = projectId ? this.projectName(projectId) : "a project";
    return !!this.notify(
      {
        id,
        type: "pm.message",
        projectId,
        target: "orchestrator",
        sessionId: fromSessionId,
        title: `${informational ? "Update" : "Message"} from the PM of ${name}`,
        data: { fromSessionId, text, informational },
      },
      !informational,
    );
  }

  private onConflict(record: ConflictRecord): void {
    if (!record.projectId) return;
    this.notify({
      id: `conflict:${record.id}`,
      type: "conflict",
      projectId: record.projectId,
      target: "pm",
      sessionId: record.existing[0]?.sessionId ?? null,
      title: `Conflict: ${record.request.purpose}`,
      data: {
        conflictId: record.id,
        workKey: record.request.workKey,
        purpose: record.request.purpose,
        requestedBy: record.request.startedBy,
        existing: record.existing,
      },
    });
  }

  private onEvents(events: RawEventEnvelope[]): void {
    this.asks.onEvents(events);
    this.memory.onEvents(events);
    this.loops.onEvents(events, (id) => this.deps.repo.find(id)?.session);
    const relevant = events.some(
      (e) =>
        e.type === "agent.turn.completed" ||
        e.type === "agent.turn.failed" ||
        e.type === "agent.turn.started" ||
        e.type === "inbox.created" ||
        // A session's repeat failure updates its open item (InboxService appends it alone).
        (e.type === "inbox.updated" && isRepeatFailure((e.payload as { item: InboxItem }).item)) ||
        e.type === "session.updated" ||
        e.type === "automation_run.updated" ||
        GITHUB_NOTICE_EVENTS.has(e.type),
    );
    if (!relevant) return;
    setImmediate(() => {
      try {
        this.cards.attach(events);
        this.delivery.onEvents(events);
        this.limits.onEvents(events);
        if (
          events.some(
            (event) =>
              event.sessionId &&
              event.type === "session.updated" &&
              (event.payload as { session: Session }).session.role !== "agent",
          )
        ) {
          void this.roles
            .releaseHeldReplacements()
            .catch((error: unknown) => this.deps.log?.(`role replacement: ${errorMessage(error)}`));
        }
        const session = (id: string) => this.deps.repo.find(id)?.session;
        const derived = [
          ...deriveNotices(events, {
            session,
            finalMessage: (sessionId, turnId) =>
              finalAssistantMessage(this.deps.db, sessionId, turnId),
            turnKind: (sessionId, turnId) => this.deps.repo.turn(sessionId, turnId)?.kind,
            mcpServer: (sessionId, itemId) => formServerOf(this.deps.repo, sessionId, itemId),
          }),
          ...deriveGithubNotices(events, session, this.deps.trustedAuthors),
        ];
        for (const { notice, wake } of derived) this.notify(notice, wake);
      } catch (error) {
        this.deps.log?.(`orchestration notices: ${errorMessage(error)}`);
      }
    });
  }

  /** Existing notices stay pending while the role is stopped by Usage. */
  releaseBudgetWakes(): void {
    this.wakes.releaseHeld();
    this.loops.relays.releaseHeld();
  }

  /** Deliver pending notices to their target with one wake (called by the scheduler). */
  private async fire(key: string): Promise<WakeResult> {
    const role: OrchestrationRole = key === "orchestrator" ? "orchestrator" : "pm";
    const projectId = role === "pm" ? key.slice(3) : null;
    if (this.notices.undelivered(role, projectId).length === 0) return "empty";
    // An archived project's sessions take no input (§13): its PM isn't woken, or started.
    if (inArchivedProject(this.deps.projects, { projectId })) return "empty";
    try {
      const current = this.roles.find(role, projectId);
      if (current && this.wakeHeld(current)) return "held";
      const session = await this.roles.ensure(role, projectId);
      if (this.wakeHeld(session)) return "held";
      if (isActiveSession(session)) return "busy";
      const result = await this.deps.sessions.send(
        session.id,
        { input: { text: WAKE_TEXT, attachments: [] }, whenBusy: "reject" },
        "agent-rishi",
      );
      if (result.heldBy?.length) return "held";
      return result.status === "sent" ? "sent" : "busy";
    } catch (error) {
      if (error instanceof ServiceError && error.code === "budget_held") return "held";
      const current = this.roles.find(role, projectId);
      if (
        error instanceof ServiceError &&
        error.code === "role_session_conflict" &&
        current &&
        this.wakeHeld(current)
      )
        return "held";
      throw error;
    }
  }

  private wakeHeld(session: Session): boolean {
    const meta = this.deps.repo.find(session.id)?.startMeta;
    return Boolean(
      meta?.roleReplacement?.heldBy?.length ||
        (session.status === "queued" && meta?.pending?.heldBy?.length) ||
        this.deps.sessions.budgetHolds(sessionBudgetTarget(session)).length,
    );
  }

  private projectName(id: string): string {
    try {
      return this.deps.projects.get(id).name;
    } catch {
      return id;
    }
  }
}

/** Scheduler key of a notice target. */
export function wakeKey(target: "pm" | "orchestrator", projectId: string | null): string {
  return target === "orchestrator" ? "orchestrator" : `pm:${projectId ?? ""}`;
}
