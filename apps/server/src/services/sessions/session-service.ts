import { randomUUID } from "node:crypto";
import type {
  AutonomyLevel,
  BudgetHold,
  BudgetTarget,
  CompactSessionResponse,
  Continuation,
  ForkSessionRequest,
  ForkSessionResponse,
  HandoffSessionRequest,
  HandoffSessionResponse,
  JsonValue,
  ModelSource,
  NewEvent,
  PmModelChoicesResponse,
  ProviderInfo,
  QueuedMessage,
  QueueSender,
  RespondRequest,
  ReviewSessionRequest,
  ReviewSessionResponse,
  SendMessageRequest,
  SendMessageResponse,
  Session,
  SessionDetail,
  StartSessionRequest,
  StartSessionResponse,
  UpdateSessionRequest,
  UserInput,
  WorkspaceRequest,
} from "@agent-rishi/contracts";
import { connectionHarness, inboxAttempts } from "@agent-rishi/contracts";
import { noteResponse } from "../../events/untrusted";
import type { SandboxService } from "../../execution/sandboxes";
import type { McpTokenStore } from "../../mcp/tokens";
import type { SettingsStore } from "../../settings-store";
import type { ArtifactService } from "../artifacts";
import type { ConnectionService } from "../connections/connection-service";
import { badRequest, conflict, errorMessage, ServiceError } from "../errors";
import type { InboxService } from "../inbox-service";
import type { ModelService } from "../models/model-service";
import {
  listProjectModelChoices,
  type PmModelChoiceDeps,
  type PmModelResolution,
  resolvePmModelSelection,
} from "../models/pm-choices";
import {
  RouteBudgetHeldError,
  type RouteCheck,
  type Routed,
  type RoutingService,
} from "../models/routing";
import { projectDefaultProvider } from "../projects/project-config";
import type { ProjectService } from "../projects/project-service";
import type { ProjectRedetector } from "../projects/redetector";
import {
  type RunnerDeps,
  type RunnerPort,
  runnerErrorCode,
  runnerForSession,
  toServiceError,
} from "../runner-port";
import type { UtilityService } from "../utility";
import { assertProjectActive, inArchivedProject } from "./archived-project";
import { archivedRoleRefusal, isArchivedRoleSession } from "./archived-role";
import { freezeChecks, roundAfter, withRound } from "./checks";
import {
  BudgetHoldError,
  DispatchClaims,
  type OperationOrder,
  OperationWithdrawnError,
  sessionBudgetTarget,
  UncertainOperationError,
} from "./claims";
import { compactingRefusal, compactionRunning, compactRefusal, startCompaction } from "./compact";
import { derivePurpose, deriveWorkKey, findConflicts } from "./conflicts";
import { compactFirst } from "./context-checkpoint";
import { continuationId } from "./continuations";
import { SessionFollowups } from "./followups";
import { type ForkPlan, forkSessionSkeleton, planFork } from "./fork";
import { planHandoff } from "./handoff";
import type { InputDecorator, TurnHooks } from "./input-decorator";
import type { LaunchFork } from "./launch-options";
import type { SessionLauncher } from "./launcher";
import type { StartedFrom } from "./origin";
import type { Outbox } from "./outbox";
import { isTransientRunnerError, isTurnRunningError, OutboxHolds } from "./outbox-holds";
import { planModeUnsupported, readOnlyUnsupported } from "./permissions";
import { autoOrder } from "./provider-order";
import type { Answerer, QuestionBroker } from "./questions";
import {
  awaitNextMessage,
  clearDispatched,
  reconcileOperation,
  recordDispatched,
} from "./reconcile";
import { applyPendingConfig, closeHosted, hostedModel, updateSession } from "./reconfigure";
import type { PendingStart, RoutableStart, SessionRepo, StoredStartMeta } from "./repo";
import { planReview } from "./review";
import type { RollbackBusy } from "./rollback";
import { extraStartMeta, fallbackMeta, roleStartDefaults } from "./start-defaults";
import { startWorkspace } from "./start-workspace";
import { cliFromSettings } from "./target-cli";
import type { ToolKindsSync } from "./tool-kinds-sync";

export interface SessionServiceDeps extends RunnerDeps {
  repo: SessionRepo;
  projects: ProjectService;
  inbox: InboxService;
  artifacts: ArtifactService;
  settings: SettingsStore;
  launcher: SessionLauncher;
  outbox: Outbox;
  questions: QuestionBroker;
  /** Revokes a stopped session's MCP tokens. */
  tokens: Pick<McpTokenStore, "revokeSession">;
  /** Writes the summary in a handoff's brief (§7.4); without it the brief quotes the last reply. */
  utility?: Pick<UtilityService, "handoffSummary">;
  /** Wait before retrying a queued message the runner could not take (default 30 s). */
  outboxRetryMs?: number;
  /** Refuses starts a project's sandboxes can't host (`docs/remote-runners.md` §8). */
  sandboxes?: Pick<SandboxService, "assertStartable" | "wants">;
  /**
   * Brings a project's record up to date with its folder (`isGitRepo`) when the start-up check
   * hasn't reached it yet (#425). Without it, starts trust the record as it is.
   */
  projectChecks?: Pick<ProjectRedetector, "current">;
  /** API-key connections a start may name (`StartSessionRequest.connectionId`). */
  connections?: Pick<ConnectionService, "get"> &
    Partial<Pick<ConnectionService, "list" | "ensureToolCheck">>;
  /**
   * The model profile (`docs/foundation.md` §5): a session's model must be one it allows for
   * agent sessions, at its start and before each new piece of model work. Absent: allow all.
   */
  models?: Pick<ModelService, "assertAllowed"> & Partial<Pick<ModelService, "refusal">>;
  newestModel?: Pick<import("../models/newest-model").NewestModelService, "resolveForNewSession">;
  /**
   * Routing (`docs/foundation.md` §6): a start left to settings takes its role's first usable
   * choice. Absent, or an empty list: the role's provider setting, then Auto, as before.
   */
  routing?: Pick<RoutingService, "route" | "ready"> &
    Partial<Pick<RoutingService, "list" | "evaluateChoice" | "label">>;
  /** The owner's tool kinds (`docs/foundation.md` §7): each turn carries them. */
  toolKinds?: Pick<ToolKindsSync, "run" | "rules">;
  /** Shared per-session and per-operation dispatch claims (§8, F10b). */
  claims?: DispatchClaims;
  /** Monotonic persisted order across starts, messages, and compactions (§8, F10b). */
  order?: OperationOrder;
  /** Synchronous dispatch-boundary budget check (§8, F10b). */
  budgetGate?: (target: BudgetTarget) => BudgetHold[];
  /** Called whenever held work is added, updated, or cleared so summaries stay current. */
  onHeldChanged?: () => void;
  /** Called when a session becomes settled or drops a held head so due work can release. */
  onReleaseDue?: (sessionId?: string) => void;
}

/** What the session service needs from the checks loop (`ChecksLoop`). */
export interface CheckRuns {
  /** End the session's check run; true when one was running. */
  cancel(sessionId: string, outcome: "stopped" | "superseded"): Promise<boolean>;
  /** Whether checks are running for the session now. */
  isRunning(sessionId: string): boolean;
}

const BUSY = new Set(["running", "waiting"]);
const NOT_STARTED = new Set(["created", "queued", "starting"]);
/** Statuses in which the next queued message is delivered. */
const FLUSHABLE = new Set(["idle", "interrupted", "failed", "stopped", "completed"]);
/** Final outcomes a stop never rewrites: the session's status keeps saying what happened. */
const FINISHED = new Set(["completed", "failed", "stopped"]);

/**
 * Agent sessions: start (with the §8.4 conflict check), messages, steering, interrupts,
 * approvals and stop. Starts return immediately; the runner work happens in the background
 * and shows up through the event stream.
 */
export class SessionService {
  /** Background launches, so tests and shutdown can await them. */
  readonly launching = new Map<string, Promise<void>>();
  /** Rewrites a turn's input at send time (the orchestration status digest, §8.4). */
  private inputDecorator: InputDecorator | undefined;
  readonly turnHooks: TurnHooks = {};
  private checkRuns: CheckRuns | undefined;
  private readonly holds: OutboxHolds;
  private readonly claims: DispatchClaims;
  private budgetGateFn: ((target: BudgetTarget) => BudgetHold[]) | undefined;
  private heldChangedFn: (() => void) | undefined;
  private releaseDueFn: ((sessionId?: string) => void) | undefined;
  /**
   * Sessions with a turn on its way to the runner (between the status check and the runner's
   * answer). Another message for one of them waits in the queue instead of racing it into a
   * second turn.
   */
  private readonly delivering = new Set<string>();
  /**
   * Sessions being stopped with their queue kept (`stopKeepingQueue`). A message for one of them
   * waits in the queue, which moves on with the rest, instead of starting a turn on it.
   */
  private readonly retiring = new Set<string>();
  private readonly recovering = new Set<RunnerPort>();

  /** Handoff previews, review findings and rollbacks (§9). */
  readonly followups: SessionFollowups;

  constructor(private readonly deps: SessionServiceDeps) {
    this.followups = new SessionFollowups(deps, this);
    this.claims = deps.claims ?? new DispatchClaims();
    this.budgetGateFn = deps.budgetGate;
    this.heldChangedFn = deps.onHeldChanged;
    this.releaseDueFn = deps.onReleaseDue;
    deps.launcher.agentChoices = (s) =>
      s.projectId && deps.settings.get().providers.autoSwitchOnLimit
        ? this.projectModelChoices(s.projectId, s).choices
        : [];
    this.holds = new OutboxHolds({
      retryMs: deps.outboxRetryMs,
      onRetry: (id) => void this.flushOutbox(id).catch(() => undefined),
    });
  }

  private budgetEnforced: () => boolean = () => false;

  factoryBudgetAdmissionEnabled(): boolean {
    return this.budgetEnforced();
  }

  /** Wire the budget gate and release notifications once `UsageService` & `BudgetRelease` exist. */
  setBudgetGate(
    gate: (target: BudgetTarget) => BudgetHold[],
    onHeldChanged?: () => void,
    onReleaseDue?: (sessionId?: string) => void,
    budgetEnforced?: () => boolean,
  ): void {
    this.budgetEnforced = budgetEnforced ?? (() => false);
    this.budgetGateFn = gate;
    this.heldChangedFn = onHeldChanged;
    this.releaseDueFn = onReleaseDue;
  }

  /** Refuse new worktrees in projects whose repository failed startup health checks. */
  setRepoDamagedCheck(
    check: (projectId: string, runner: RunnerPort) => Promise<string | null> | string | null,
  ): void {
    this.deps.launcher.setRepoDamagedCheck(check);
  }

  /** Try to claim `sessionId` (and optionally `operationId`) for dispatch (§8, F10b). */
  tryClaim(sessionId: string, operationId?: string): (() => void) | null {
    return this.claims.tryClaim(sessionId, operationId);
  }

  /** True when `sessionId` (or specific `operationId`) is currently claimed for dispatch. */
  isClaimed(sessionId: string, operationId?: string): boolean {
    return operationId ? this.claims.hasOperation(operationId) : this.claims.hasSession(sessionId);
  }

  /** Synchronous budget check at a dispatch boundary (§8, F10b). */
  budgetHolds(target: BudgetTarget): BudgetHold[] {
    return this.budgetGateFn?.(target) ?? [];
  }

  setInputDecorator(fn: InputDecorator): void {
    this.inputDecorator = fn;
  }

  /** The checks loop (§9 Project checks): Stop and new messages end a check run. */
  setCheckRuns(runs: CheckRuns): void {
    this.checkRuns = runs;
  }

  /**
   * Model and effort (applied on the next turn), autonomy and plan mode (pushed to the runner)
   * or title.
   */
  update(id: string, req: UpdateSessionRequest): Promise<Session> {
    if (
      (req.autonomy !== undefined || req.planMode === true) &&
      this.deps.repo.get(id).team &&
      (req.planMode === true || (req.autonomy !== undefined && req.autonomy !== "read_only"))
    ) {
      throw badRequest(
        "Team sessions use their approved role permissions",
        "team_permissions_fixed",
      );
    }
    if (req.untilChecksPass !== undefined || req.checkRounds !== undefined) {
      const session = this.deps.repo.get(id);
      if (session.role !== "agent" || !session.checks?.commands.length) {
        throw badRequest(
          "This session has no project checks: add `checks` to .agent-rishi/project.json and start a new session",
          "no_checks",
        );
      }
    }
    if (req.autonomy === "read_only" || req.planMode !== undefined) {
      const session = this.deps.repo.get(id);
      if (req.autonomy === "read_only") {
        this.assertReadOnlySupported(session.role, session.provider, req.autonomy, id);
      }
      if (req.planMode !== undefined) {
        this.assertPlanModeSupported(session.role, session.provider, id);
      }
    }
    const before = req.model !== undefined ? this.deps.repo.get(id) : null;
    if (before && req.model !== undefined) {
      this.assertConnectionModel(before, req.model);
      this.assertModelAllowed({ ...before, model: req.model });
    }
    return updateSession(this.deps.repo, this.runnerOf(id), id, req).then((session) => {
      if (before && session.connectionId && session.model && session.model !== before.model) {
        this.checkModelToolUse(session);
      }
      return session;
    });
  }

  /**
   * A connection session that changed to another model: that model's tool-call check (§4.2),
   * when it has none yet. It runs on its own; nothing waits for it and it never fails.
   */
  private checkModelToolUse(session: Session): void {
    const ensure = this.deps.connections?.ensureToolCheck?.bind(this.deps.connections);
    if (!session.connectionId || !session.model || !ensure) return;
    void ensure(session.connectionId, session.model, {
      id: session.id,
      role: session.role,
      projectId: session.projectId,
    });
  }

  /**
   * Refuse (`model_not_allowed`) a session whose model the profile doesn't allow for agent
   * sessions (`docs/foundation.md` §5): checked on what the session will run on, after its
   * defaults and connection are resolved.
   */
  private assertModelAllowed(session: Pick<Session, "provider" | "model" | "connectionId">): void {
    this.deps.models?.assertAllowed({
      provider: session.provider,
      model: session.model,
      connectionId: session.connectionId,
    });
  }

  /**
   * A session on a connection changes only to another model that connection lists: any other
   * model (or the CLI's default) could run on the CLI's own sign-in instead.
   */
  private assertConnectionModel(session: Session, model: string | null): void {
    if (!session.connectionId) return;
    const c = this.deps.connections?.get(session.connectionId);
    if (!model || !c?.models.some((m) => m.id === model)) {
      throw badRequest(
        `This session runs on ${c?.name ?? "a connection"}: choose one of the models it lists`,
        "connection_model_unknown",
      );
    }
  }

  /**
   * Reject the `read_only` level on a provider that cannot enforce it (§11.2), as loaded by the
   * session's runner (the home runner for a session not made yet).
   */
  private assertReadOnlySupported(
    role: Session["role"],
    providerId: string,
    level: AutonomyLevel,
    sessionId?: string,
  ) {
    const problem = readOnlyUnsupported(role, level, this.provider(providerId, sessionId));
    if (problem) throw badRequest(problem, "read_only_unsupported");
  }

  /** Reject plan mode for role sessions and on providers without `capabilities.planMode`. */
  private assertPlanModeSupported(role: Session["role"], providerId: string, sessionId?: string) {
    const problem = planModeUnsupported(role, this.provider(providerId, sessionId));
    if (problem) throw badRequest(problem, "plan_mode_unsupported");
  }

  detail(id: string): SessionDetail {
    const found = this.deps.repo.find(id);
    if (!found) this.missing(id);
    return {
      session: found.session,
      usage: found.usage,
      followups: this.deps.repo.latestFollowups(found.session),
      startMeta: this.deps.repo.publicStartMeta(found.startMeta),
      queuedMessages: this.deps.outbox.count(id),
    };
  }

  /** Preview Usage holds before changing the session or queue of an existing role. */
  startBudgetHolds(req: StartSessionRequest, original?: Session): BudgetHold[] {
    if (!this.budgetEnforced()) return [];
    const project = req.projectId ? this.deps.projects.get(req.projectId) : null;
    let routed: Routed | null = null;
    try {
      routed = this.routeStart(req, project);
    } catch (error) {
      if (error instanceof RouteBudgetHeldError) return error.holds;
      throw error;
    }
    const session = this.buildSession(
      req,
      project,
      { purpose: "", workKey: "", scope: { projectId: req.projectId }, queued: true },
      routed,
    );
    const next = this.budgetHolds(sessionBudgetTarget(session, null));
    return original
      ? [
          ...next,
          ...this.budgetHolds(sessionBudgetTarget(original)).filter(
            (hold) => hold.sessionId === original.id,
          ),
        ]
      : next;
  }

  async start(
    req: StartSessionRequest,
    options?: {
      factoryAdmission?: boolean;
      roleAdmission?: boolean;
      pmPolicyFallback?: boolean;
      reservedSessionId?: string;
      team?: NonNullable<Session["team"]>;
      teamModel?: string | null;
      rolePredecessorId?: string;
      automationRunId?: string;
      triageItemId?: string;
      beforeDispatch?: (session: Session) => void;
    },
  ): Promise<StartSessionResponse> {
    const { repo, projects } = this.deps;
    // The workspace follows `isGitRepo`: read it once the folder has been checked since start.
    if (req.projectId) await this.deps.projectChecks?.current(req.projectId);
    const project = req.projectId ? projects.get(req.projectId) : null;
    if (project?.archivedAt) throw badRequest("The project is archived", "project_archived");
    if (!project && req.role !== "orchestrator") {
      throw badRequest("projectId is required for this role", "project_required");
    }
    // Refused before the conflict check: a worktree that can't be made is never queued either.
    const workspace = startWorkspace(req.workspace, project);
    const purpose = derivePurpose(req.purpose, req.input?.text);
    const workKey = deriveWorkKey({
      workKey: req.workKey,
      issueNumber: req.issue?.number,
      purpose,
    });
    const scope = { projectId: req.projectId, ...req.scope };

    const conflicts = findConflicts(
      { workKey, scope },
      repo.conflictWork(req.projectId).filter((work) => work.id !== options?.automationRunId),
    );
    let queuedBehind: string[] = [];
    let forced: StoredStartMeta["forced"] = null;
    if (conflicts.length > 0) {
      const decision = req.conflict;
      if (!decision) return { status: "conflict", existing: conflicts };
      switch (decision.resolution) {
        case "skip":
          return { status: "skipped" };
        case "join": {
          const target = repo.get(decision.sessionId);
          if (target.projectId !== req.projectId) {
            throw badRequest("Can only join a session in the same project", "join_mismatch");
          }
          let heldBy: BudgetHold[] | undefined;
          if (req.input && options?.automationRunId) {
            heldBy = this.queueAutomationMessage(
              target.id,
              req.input,
              options.automationRunId,
            ).heldBy;
          } else if (req.input) {
            const res = await this.send(
              target.id,
              { input: req.input, whenBusy: "queue" },
              req.startedBy.kind,
            );
            heldBy = res.heldBy;
          }
          return {
            status: "joined",
            sessionId: target.id,
            ...(heldBy?.length ? { heldBy } : {}),
          };
        }
        case "wait":
          queuedBehind = decision.behindId ? [decision.behindId] : conflicts.map((c) => c.id);
          break;
        case "force":
          forced = { reason: decision.reason, conflictsWith: conflicts.map((c) => c.id) };
          break;
      }
    }

    const conflictWait = queuedBehind.length > 0;
    const automationOwned =
      options?.automationRunId || options?.triageItemId ? (true as const) : undefined;
    const factoryOwner = options?.factoryAdmission
      ? { provider: req.provider ?? null, model: req.model ?? null }
      : null;
    const roleOwned =
      options?.roleAdmission && req.role !== "agent" && !conflictWait ? (true as const) : undefined;
    const routable = this.routableSpec(req);
    if (factoryOwner && !conflictWait) {
      const existing = repo
        .queuedWithMeta()
        .find(
          ({ session, meta }) =>
            session.projectId === req.projectId &&
            session.workKey === workKey &&
            meta?.pending?.factoryOwned,
        );
      const pending = existing?.meta?.pending;
      if (
        existing &&
        pending?.factoryOwned &&
        (pending.factoryOwned.provider !== factoryOwner.provider ||
          pending.factoryOwned.model !== factoryOwner.model)
      ) {
        await this.stop(existing.session.id);
      } else if (existing && pending) {
        const sessionId = existing.session.id;
        const storedInput = req.input && this.externalize(existing.session, req.input);
        repo.setStartMeta(sessionId, (current) => {
          if (!current?.pending) return current ?? fallbackMeta();
          return { ...current, pending: { ...current.pending, input: storedInput, workspace } };
        });
        if (await this.releaseHeldStart(existing.session, "factory", options?.beforeDispatch)) {
          return { status: "started", sessionId };
        }
        const current = repo.find(sessionId);
        if (current?.session.status === "stopped") return { status: "skipped" };
        const heldBy = current?.startMeta?.pending?.heldBy;
        return { status: "queued", sessionId, behind: [], ...(heldBy?.length ? { heldBy } : {}) };
      }
    }
    let routed: Routed | null = null;
    let heldBy: BudgetHold[] | undefined;
    let routeWasBudgetHeld = false;
    let pmResolved: PmModelResolution | null = null;
    let resolvedReq = req;
    if (options?.pmPolicyFallback && req.role === "agent" && project) {
      pmResolved = resolvePmModelSelection(this.pmChoiceDeps(project, req), project, {
        connectionId: req.connectionId ?? null,
        provider: req.provider ?? null,
        model: req.model ?? null,
      });
      if (pmResolved.kind === "selected") {
        resolvedReq = {
          ...req,
          provider: pmResolved.target.provider as StartSessionRequest["provider"],
          connectionId: pmResolved.target.connectionId ?? undefined,
          model: pmResolved.target.model ?? undefined,
        };
        if (pmResolved.route) {
          routed = { target: pmResolved.target, route: pmResolved.route };
        }
      } else {
        routeWasBudgetHeld = true;
        if (pmResolved.heldBy.length > 0) heldBy = pmResolved.heldBy;
      }
    } else {
      try {
        routed = this.routeStart(req, project);
      } catch (error) {
        if (!(error instanceof RouteBudgetHeldError)) throw error;
        heldBy = error.holds;
        routeWasBudgetHeld = true;
      }
    }

    const waitingModel =
      pmResolved?.kind === "queued"
        ? {
            requestedConnectionId: req.connectionId ?? null,
            requestedProvider: req.provider ?? null,
            requestedModel: req.model ?? null,
            reason: pmResolved.reason,
            blockerKey: pmResolved.blockerKey,
          }
        : undefined;

    let session = this.buildSession(
      resolvedReq,
      project,
      {
        purpose,
        workKey,
        scope,
        queued: conflictWait || Boolean(heldBy?.length) || Boolean(waitingModel),
      },
      routed,
      routeWasBudgetHeld,
    );
    if (options?.team)
      session = {
        ...session,
        team: options.team,
        ...(options.teamModel !== undefined ? { model: options.teamModel } : {}),
      };
    if (!routeWasBudgetHeld) {
      this.assertModelAllowed(session);
      const directHolds = this.budgetHolds(sessionBudgetTarget(session, null));
      if (directHolds.length > 0) {
        heldBy = directHolds;
        session = { ...session, status: "queued" };
      }
    }

    if (options?.reservedSessionId) session = { ...session, id: options.reservedSessionId };
    if (options?.automationRunId)
      session = { ...session, automationRunId: options.automationRunId };
    const queued = conflictWait || Boolean(heldBy?.length) || Boolean(waitingModel);
    const operationId = randomUUID();
    const orderKey = this.nextOrder();
    const storedInput = req.input && this.externalize(session, req.input);
    const pendingRoutable =
      !waitingModel && routable && (routeWasBudgetHeld || (this.deps.routing && !routed));
    const meta: StoredStartMeta = {
      workspaceMode: workspace.mode,
      workspaceFallback: null,
      forced,
      queuedBehind,
      // A pending start keeps its pasted images and files as artifacts, like a queued message.
      pending: queued
        ? {
            ...(storedInput ? { input: storedInput } : {}),
            workspace,
            ...(orderKey !== undefined ? { orderKey } : {}),
            operationId,
            ...(heldBy?.length ? { heldBy } : {}),
            ...(pendingRoutable ? { routable } : {}),
            ...(waitingModel ? { waitingModel, pmDelegation: true as const } : {}),
            ...(conflictWait ? { conflictWait: true } : {}),
            ...(factoryOwner && !conflictWait ? { factoryOwned: factoryOwner } : {}),
            ...(roleOwned ? { roleOwned } : {}),
            ...(automationOwned ? { automationOwned } : {}),
            ...(options?.triageItemId ? { triageItemId: options.triageItemId } : {}),
          }
        : null,
      ...(routed ? { routing: routed.route } : {}),
      ...(cliFromSettings(req, options) ? { cliFromSettings: true as const } : {}),
      ...extraStartMeta(this.deps, req, session.provider, routed, options?.rolePredecessorId),
    };
    repo.create(session, meta);
    if (queued) {
      if (heldBy?.length && !conflictWait) this.notifyHeldChanged();
      return {
        status: "queued",
        sessionId: session.id,
        behind: queuedBehind,
        ...(heldBy?.length ? { heldBy } : {}),
        ...(waitingModel ? { waitingReason: waitingModel.reason } : {}),
      };
    }
    const dispatch = factoryOwner ? Promise.withResolvers<void>() : undefined;
    const awaitAcceptance = automationOwned || (options?.roleAdmission && this.budgetEnforced());
    const launch = this.launchInBackground(session.id, req.input, workspace, undefined, {
      storedInput,
      operationId,
      orderKey,
      routable,
      factoryOwned: factoryOwner ?? undefined,
      roleOwned,
      automationOwned,
      triageItemId: options?.triageItemId,
      beforeDispatch: dispatch
        ? (latest) => {
            options?.beforeDispatch?.(latest);
            dispatch.resolve();
          }
        : undefined,
    });
    if (awaitAcceptance) await launch;
    else if (dispatch) await Promise.race([dispatch.promise, launch]);
    if (awaitAcceptance || dispatch) {
      const current = repo.find(session.id);
      if (current?.session.status === "stopped") return { status: "skipped" };
      const parked = current?.startMeta?.pending;
      if (parked?.heldBy?.length) {
        return { status: "queued", sessionId: session.id, behind: [], heldBy: parked.heldBy };
      }
    }
    return { status: "started", sessionId: session.id };
  }

  /**
   * Fork an agent session (§9): a new session with a copy of its conversation, in a new
   * worktree started from its latest checkpoint, or from a named turn's ("Fork from here",
   * `fork.ts`). The worktree is made in the background.
   */
  async fork(id: string, req: ForkSessionRequest): Promise<ForkSessionResponse> {
    const { repo, projects } = this.deps;
    await this.sourceProjectChecked(id);
    const sessionId = randomUUID();
    const operationId = randomUUID();
    let plan: Awaited<ReturnType<typeof planFork>>;
    try {
      plan = await planFork(
        {
          repo,
          projects,
          runner: this.runnerOf(id),
          toolKinds: this.deps.toolKinds,
          budgetGate: this.budgetGateFn,
          sessionId,
          operationId,
        },
        id,
        req,
      );
    } catch (error) {
      if (!(error instanceof BudgetHoldError)) throw error;
      const skeleton = forkSessionSkeleton(
        { repo, projects, runner: this.runnerOf(id) },
        id,
        req,
        sessionId,
      );
      this.assertModelAllowed(skeleton.session);
      const orderKey = this.nextOrder();
      repo.create(skeleton.session, {
        ...skeleton.meta,
        pending: {
          workspace: { mode: "worktree" },
          ...(orderKey !== undefined ? { orderKey } : {}),
          operationId,
          heldBy: error.holds,
          forkRequest: { sourceId: id, req },
        },
      });
      this.notifyHeldChanged();
      return { sessionId: skeleton.session.id, status: "queued", heldBy: error.holds };
    }
    return this.launchPlan(plan, operationId);
  }

  /** Create a planned fork, handoff or review and launch it, or queue it while a budget holds it. */
  launchPlan(
    plan: ForkPlan,
    operationId = randomUUID(),
    onCreated?: (session: Session) => void,
  ): ForkSessionResponse {
    const { session, meta, start } = plan;
    this.assertModelAllowed(session);
    const holds = this.budgetHolds(sessionBudgetTarget(session, session.id));
    if (holds.length > 0) {
      const orderKey = this.nextOrder();
      const pending = {
        workspace: start.workspace,
        fork: start.fork,
        ...(orderKey !== undefined ? { orderKey } : {}),
        operationId,
        heldBy: holds,
      };
      this.deps.repo.create({ ...session, status: "queued" }, { ...meta, pending });
      onCreated?.(session);
      this.notifyHeldChanged();
      return { sessionId: session.id, status: "queued", heldBy: holds };
    }
    this.deps.repo.create(session, meta);
    onCreated?.(session);
    this.launchInBackground(session.id, undefined, start.workspace, start.fork, { operationId });
    return { sessionId: session.id };
  }

  /**
   * Hand an agent session off (§9): a new session, on any provider, with its code as a fork has
   * it and a brief of its work as the first message, which starts a turn (`handoff.ts`). The
   * worktree is made in the background. The brief is kept with the start metadata, and the
   * launcher sends it with whichever start opens the session, so a failed first start keeps it.
   */
  async handoff(
    id: string,
    req: HandoffSessionRequest,
    by?: StartedFrom,
  ): Promise<HandoffSessionResponse> {
    const { repo, projects, utility } = this.deps;
    await this.sourceProjectChecked(id);
    const deps = { repo, projects, runner: this.runnerOf(id), utility };
    return this.launchPlan(await planHandoff(deps, id, req, by));
  }

  /**
   * Review an agent session's changes (§9): a new read-only session, on any provider that
   * enforces read-only, with its code as a handoff has it and a review brief as the first
   * message, which starts a turn (`review.ts`). The worktree is made in the background, and the
   * launcher delivers the brief as it does a handoff's.
   */
  async review(
    id: string,
    req: ReviewSessionRequest,
    by?: StartedFrom,
  ): Promise<ReviewSessionResponse> {
    const { repo, projects } = this.deps;
    await this.sourceProjectChecked(id);
    const deps = { repo, projects, runner: this.runnerOf(id) };
    return this.launchPlan(await planReview(deps, id, req, by));
  }

  /** Do `work` while no turn can start: messages that arrive meanwhile queue, and go after it. */
  async whileIdle<T>(
    id: string,
    refuse: (busy: Omit<RollbackBusy, "shared">) => ServiceError | null,
    work: () => Promise<T>,
  ): Promise<T> {
    const releaseClaim = this.claims.tryClaim(id, randomUUID());
    const refusal = refuse({
      delivering: !releaseClaim || this.delivering.has(id) || this.retiring.has(id),
      queued: this.deps.outbox.count(id),
      checking: this.checkRuns?.isRunning(id) ?? false,
    });
    if (refusal || !releaseClaim) {
      releaseClaim?.();
      throw refusal ?? conflict("Wait for the running turn to finish", "turn_running");
    }
    this.delivering.add(id);
    try {
      return await work();
    } finally {
      this.delivering.delete(id);
      releaseClaim();
      this.flushIfSettled(id);
    }
  }

  /** Fork, handoff and review refuse a project that isn't a git repository: check it first. */
  private async sourceProjectChecked(sessionId: string): Promise<void> {
    const projectId = this.deps.repo.find(sessionId)?.session.projectId;
    if (projectId) await this.deps.projectChecks?.current(projectId);
  }

  /** Start a queued session whose blockers finished (called by the queue). */
  startQueued(session: Session): Promise<boolean> {
    return this.releaseHeldStart(session);
  }

  /**
   * Attempt to release and launch a queued start under `DispatchClaims`, re-routing when
   * `routable`, running deferred `forkRequest`, re-checking conflicts and `budgetGate`
   * synchronously right before launching (§8, F10b). Returns true when launched.
   */
  async releaseHeldStart(
    session: Session,
    owner?: "factory" | "role" | "automation",
    beforeDispatch?: (session: Session) => void,
  ): Promise<boolean> {
    const initial = this.deps.repo.find(session.id);
    if (initial?.session.status !== "queued") return false;
    if (this.isRecovering(session.id)) return false;
    if (owner === "automation" && !this.runnerOf(session.id).isConnected()) return false;
    const initialPending = initial.startMeta?.pending;
    if (
      initialPending?.uncertain ||
      (initialPending?.factoryOwned && owner !== "factory") ||
      (initialPending?.roleOwned && owner !== "role") ||
      (initialPending?.automationOwned && owner !== "automation")
    ) {
      return false;
    }
    const opId = initialPending?.operationId ?? randomUUID();
    const releaseClaim = this.claims.tryClaim(session.id, opId);
    if (!releaseClaim) return false;
    let handoffToBackground = false;
    try {
      const found = this.deps.repo.find(session.id);
      if (found?.session.status !== "queued") return false;
      const current = found.session;
      const meta = found.startMeta ?? fallbackMeta();
      const pending = meta.pending;
      if (pending?.uncertain || inArchivedProject(this.deps.projects, current)) return false;

      if (pending?.conflictWait || meta.queuedBehind.length > 0) {
        const remaining = findConflicts(
          { workKey: current.workKey, scope: current.scope },
          this.deps.repo.conflictWork(current.projectId),
        ).filter((c) => c.id !== current.id && c.id !== current.automationRunId);
        if (remaining.length > 0) return false;
      }

      if (pending?.waitingModel) {
        const resolved = this.reResolveWaitingModel(current, meta, pending);
        if (resolved !== "ok") return false;
      } else if (pending?.routable) {
        const rerouted = this.reRoutePendingStart(current, meta, pending);
        if (rerouted === "held") return false;
        if (rerouted === "failed") return false;
      }

      const fresh = this.deps.repo.find(session.id);
      if (fresh?.session.status !== "queued") return false;
      const targetSession = fresh.session;
      const freshMeta = fresh.startMeta ?? meta;
      const freshPending = freshMeta.pending ?? pending;

      if (freshPending?.forkRequest) {
        const holds = this.budgetHolds(sessionBudgetTarget(targetSession, targetSession.id));
        if (holds.length > 0) {
          this.updatePendingHold(session.id, freshMeta, freshPending, holds);
          return false;
        }
        const { sourceId, req } = freshPending.forkRequest;
        let plan: Awaited<ReturnType<typeof planFork>>;
        try {
          plan = await planFork(
            {
              repo: this.deps.repo,
              projects: this.deps.projects,
              runner: this.runnerOf(sourceId),
              toolKinds: this.deps.toolKinds,
              budgetGate: this.budgetGateFn,
              sessionId: targetSession.id,
              operationId: opId,
            },
            sourceId,
            req,
          );
        } catch (error) {
          if (error instanceof BudgetHoldError) {
            this.updatePendingHold(session.id, freshMeta, freshPending, error.holds);
            return false;
          }
          this.clearPendingOnFailure(session.id, freshMeta);
          this.deps.launcher.fail(session.id, "start", error);
          return false;
        }
        const check = this.deps.repo.find(session.id);
        if (
          check?.session.status !== "queued" ||
          inArchivedProject(this.deps.projects, check.session)
        ) {
          return false;
        }
        const postHolds = this.budgetHolds(sessionBudgetTarget(plan.session, plan.session.id));
        if (postHolds.length > 0) {
          this.deps.repo.update(session.id, (s) => ({
            ...s,
            resumeToken: plan.session.resumeToken,
            forkedFrom: plan.session.forkedFrom,
          }));
          this.deps.repo.setStartMeta(session.id, (m) => ({
            ...(m ?? freshMeta),
            queuedBehind: [],
            forkStart: plan.start,
            pending: {
              workspace: plan.start.workspace,
              fork: plan.start.fork,
              ...(freshPending.orderKey !== undefined ? { orderKey: freshPending.orderKey } : {}),
              operationId: opId,
              heldBy: postHolds,
            },
          }));
          this.notifyHeldChanged();
          return false;
        }
        this.deps.repo.setStartMeta(session.id, (m) => ({
          ...(m ?? freshMeta),
          queuedBehind: [],
          forkStart: plan.start,
          pending: null,
        }));
        this.deps.repo.update(session.id, (s) =>
          s.status === "queued"
            ? {
                ...s,
                resumeToken: plan.session.resumeToken,
                forkedFrom: plan.session.forkedFrom,
                status: "starting",
              }
            : s,
        );
        if (freshPending.heldBy?.length) this.notifyHeldChanged();
        handoffToBackground = true;
        this.launchInBackground(session.id, undefined, plan.start.workspace, plan.start.fork, {
          operationId: opId,
        }).finally(releaseClaim);
        return true;
      }

      const holds = this.budgetHolds(sessionBudgetTarget(targetSession, targetSession.id));
      if (holds.length > 0) {
        this.updatePendingHold(session.id, freshMeta, freshPending, holds);
        return false;
      }

      this.deps.repo.setStartMeta(session.id, (m) => ({
        ...(m ?? freshMeta),
        queuedBehind: [],
        pending: null,
      }));
      this.deps.repo.update(session.id, (s) =>
        s.status === "queued" ? { ...s, status: "starting" } : s,
      );
      if (freshPending?.heldBy?.length) this.notifyHeldChanged();
      handoffToBackground = true;
      const dispatch = owner === "factory" ? Promise.withResolvers<void>() : undefined;
      const launch = this.launchInBackground(
        session.id,
        freshPending?.input,
        freshPending?.workspace ?? { mode: freshMeta.workspaceMode },
        freshPending?.fork ?? freshMeta.forkStart?.fork ?? undefined,
        {
          storedInput: freshPending?.input,
          operationId: opId,
          orderKey: freshPending?.orderKey,
          routable: freshPending?.routable,
          factoryOwned: freshPending?.factoryOwned,
          roleOwned: freshPending?.roleOwned,
          automationOwned: freshPending?.automationOwned,
          triageItemId: freshPending?.triageItemId,
          beforeDispatch: dispatch
            ? (latest) => {
                beforeDispatch?.(latest);
                dispatch.resolve();
              }
            : undefined,
        },
      ).finally(releaseClaim);
      if (owner === "automation") await launch;
      else if (dispatch) await Promise.race([dispatch.promise, launch]);
      if (owner === "automation" || dispatch) {
        const current = this.deps.repo.find(session.id);
        if (
          current?.session.status === "stopped" ||
          current?.startMeta?.pending?.factoryOwned ||
          current?.startMeta?.pending?.automationOwned
        ) {
          return false;
        }
      }
      return true;
    } finally {
      if (!handoffToBackground) releaseClaim();
    }
  }

  /** Send now, steer or queue (`whenBusy`); `from` labels the message if it is queued. */
  async send(
    id: string,
    req: SendMessageRequest,
    from: QueueSender = "user",
    beforeDispatch?: () => void,
  ): Promise<SendMessageResponse & { awaitingFactoryAdmission?: boolean }> {
    const session = this.deps.repo.get(id);
    assertProjectActive(this.deps.projects, session);
    if (from === "factory" && req.input.factoryIntent) {
      const previous = await this.readmitFactoryOutbox(
        id,
        "message",
        req.input.factoryIntent,
        req.input.text,
        beforeDispatch,
      );
      if (previous) return previous;
      const holds = this.budgetHolds(sessionBudgetTarget(session));
      if (holds.length) {
        const queued = this.enqueue(id, req.input, from, undefined, { heldBy: holds });
        this.notifyHeldChanged();
        return queued;
      }
      const { factoryIntent, ...input } = req.input;
      if (
        this.budgetEnforced() &&
        (BUSY.has(session.status) ||
          NOT_STARTED.has(session.status) ||
          this.claims.hasSession(id) ||
          this.delivering.has(id) ||
          this.retiring.has(id) ||
          this.deps.outbox.peek(id))
      ) {
        return this.parkFactoryFollowup(id, req.input);
      }
      req = { ...req, input };
      return this.sendFollowup(id, req, from, factoryIntent, beforeDispatch);
    }
    const {
      factoryIntent: _intent,
      automationIntent: _owner,
      continuation: _continuation,
      budgetSourceSessionId: _replay,
      ...input
    } = req.input;
    return this.sendFollowup(id, { ...req, input }, from);
  }

  private async sendFollowup(
    id: string,
    req: SendMessageRequest,
    from: QueueSender,
    factoryIntent?: string,
    beforeDispatch?: () => void,
  ): Promise<SendMessageResponse & { awaitingFactoryAdmission?: boolean }> {
    // A start Agent Rishi can't tell the outcome of waits for a person: their message is the answer.
    if (from === "user" && this.deps.repo.find(id)?.startMeta?.pending?.uncertain) {
      awaitNextMessage(this.deps.repo, id);
    }
    const session = this.deps.repo.get(id);
    // A newer session holds the role: this one stays archived (§8.1).
    if (isArchivedRoleSession(session)) throw archivedRoleRefusal(session);
    const replacementHolds = this.deps.repo.find(id)?.startMeta?.roleReplacement?.heldBy;
    if (replacementHolds?.length) {
      if (req.whenBusy === "reject") {
        throw conflict(replacementHolds[0]?.reason ?? "Held by budget", "budget_held");
      }
      const response = this.enqueue(id, req.input, from, undefined, { heldBy: replacementHolds });
      this.notifyHeldChanged();
      return response;
    }
    if (NOT_STARTED.has(session.status)) {
      const pending = this.deps.repo.find(id)?.startMeta?.pending;
      const heldBy = pending?.heldBy;
      const response = this.enqueue(id, req.input, from, undefined, { heldBy });
      if (heldBy?.length) this.notifyHeldChanged();
      return response;
    }
    // A turn on its way to the runner counts as running, though there is nothing to steer yet.
    // So does a session being retired: the message moves on with its queue (`stopKeepingQueue`).
    const delivering =
      this.delivering.has(id) ||
      this.retiring.has(id) ||
      this.claims.hasSession(id) ||
      this.deps.repo.find(id)?.startMeta?.roleReplacement?.phase === "retiring";
    if (BUSY.has(session.status) || delivering) {
      const heldBy = this.budgetHolds(sessionBudgetTarget(session));
      if (heldBy.length) {
        if (req.whenBusy === "reject") {
          throw conflict(heldBy[0]?.reason ?? "Held by budget", "budget_held");
        }
        const queued = this.enqueue(id, req.input, from, undefined, { heldBy });
        this.notifyHeldChanged();
        return queued;
      }
      if (req.whenBusy === "reject") throw conflict("A turn is running", "turn_running");
      if (req.whenBusy === "steer" && !delivering) {
        try {
          return await this.steer(id, req.input, from);
        } catch (error) {
          // A compaction can't be steered: the message goes once it ends.
          if (runnerErrorCode(error) !== "compacting") throw error;
        }
      }
      return this.enqueue(id, req.input, from);
    }
    // Never overtake a held/uncertain item or held compaction waiting at the head of the outbox.
    const existingHead = this.deps.outbox.peek(id);
    if (
      existingHead &&
      (existingHead.heldBy?.length || existingHead.uncertain || existingHead.kind === "compact")
    ) {
      if (req.whenBusy === "reject")
        throw conflict("Messages are waiting to be sent", "turn_running");
      return this.enqueue(id, req.input, from);
    }
    // Its place in the queue, should it end up there: ahead of messages that arrive meanwhile.
    const place = this.deps.outbox.reserve();
    // A nearly full conversation is compacted first; one that can't start doesn't hold it up.
    const compacting = compactFirst(this.deps, session, from, () =>
      this.budgetHolds(sessionBudgetTarget(session)),
    );
    if (compacting && (await this.compact(id).then(Boolean, () => false))) {
      if (req.whenBusy === "reject") throw conflict("Compacting first", "turn_running");
      return this.enqueue(id, req.input, from, place);
    }
    const opId = randomUUID();
    const releaseClaim = this.claims.tryClaim(id, opId);
    if (!releaseClaim) {
      if (req.whenBusy === "reject") throw conflict("A turn is running", "turn_running");
      return this.enqueue(id, req.input, from, place);
    }
    try {
      await this.sendNow(session, req.input, from, { operationId: opId, beforeDispatch });
    } catch (error) {
      if (error instanceof BudgetHoldError) {
        if (req.whenBusy === "reject") {
          throw conflict(error.holds[0]?.reason ?? "Held by budget", "budget_held");
        }
        const input = factoryIntent ? { ...req.input, factoryIntent } : req.input;
        const queued = this.enqueue(id, input, from, place, {
          id: opId,
          heldBy: error.holds,
        });
        this.notifyHeldChanged();
        return queued;
      }
      if (error instanceof UncertainOperationError) {
        this.enqueue(id, req.input, from, place, { id: opId, uncertain: true });
        return { status: "queued" };
      }
      // The provider is still running a turn the server had not seen: the message waits for it.
      if (isTurnRunningError(error)) {
        if (req.whenBusy === "reject") throw conflict("A turn is running", "turn_running");
        if (factoryIntent && this.budgetEnforced()) {
          return this.parkFactoryFollowup(id, { ...req.input, factoryIntent }, place);
        }
        const queued = this.enqueue(id, req.input, from, place);
        this.flushIfSettled(id);
        return queued;
      }
      // Agent Rishi's own roles never lose a message to a runner restart: it waits in the queue.
      // The user sees the error instead; a wake (`reject`) is retried by its scheduler.
      if (from === "user" || req.whenBusy === "reject" || !isTransientRunnerError(error)) {
        throw error;
      }
      this.holds.hold(id, true);
      if (factoryIntent && this.budgetEnforced()) {
        return this.parkFactoryFollowup(id, { ...req.input, factoryIntent }, place);
      }
      return this.enqueue(id, req.input, from, place);
    } finally {
      releaseClaim();
    }
    this.holds.release(id);
    return { status: "sent" };
  }

  private parkFactoryFollowup(id: string, input: UserInput, at?: string) {
    return { ...this.enqueue(id, input, "factory", at), awaitingFactoryAdmission: true };
  }

  async steer(
    id: string,
    raw: UserInput,
    from: QueueSender = "user",
    original?: QueuedMessage,
  ): Promise<SendMessageResponse> {
    const session = this.deps.repo.get(id);
    assertProjectActive(this.deps.projects, session);
    if (!BUSY.has(session.status)) throw conflict("No turn is running", "no_turn");
    if (!this.provider(session.provider, id)?.capabilities.steer) {
      throw conflict("This provider cannot steer a running turn", "unsupported");
    }
    if (compactionRunning(this.deps.repo, session)) throw compactingRefusal();
    this.assertModelAllowed({ ...session, model: hostedModel(this.deps.repo, session) });
    const initialHolds = this.budgetHolds(sessionBudgetTarget(session));
    const place = original?.createdAt ?? this.deps.outbox.reserve();
    if (initialHolds.length > 0) {
      if (!original) {
        const queued = this.enqueue(id, raw, from, place, { heldBy: initialHolds });
        this.notifyHeldChanged();
        return queued;
      }
      return { status: "queued", heldBy: initialHolds };
    }
    const opId = original?.id ?? randomUUID();
    const releaseClaim = original ? () => {} : this.claims.tryClaim(id, opId);
    if (!releaseClaim) {
      return this.enqueue(id, raw, from, place);
    }
    const input = { ...this.forRunner(session, raw), deliveryId: original?.id };
    try {
      const runner = this.runnerOf(id);
      // Folded into the turn: from now on that turn is no longer the user's alone.
      this.turnHooks.steered?.(session, input, from);
      const steer = (toolKindsDigest: string | undefined) => {
        if (original && !this.deps.outbox.get(id, original.id)) {
          throw new OperationWithdrawnError();
        }
        const current = this.deps.repo.get(id);
        const holds = this.budgetHolds(sessionBudgetTarget(current));
        if (holds.length > 0) throw new BudgetHoldError(holds);
        return runner.request({
          name: "session.steer",
          operationId: opId,
          sessionId: id,
          input,
          ...(toolKindsDigest ? { toolKindsDigest } : {}),
        });
      };
      if (this.deps.toolKinds) await this.deps.toolKinds.run(runner, steer);
      else await steer(undefined);
      if (original?.heldBy?.length) this.notifyHeldChanged();
      return { status: "steered" };
    } catch (error) {
      if (error instanceof OperationWithdrawnError) {
        if (original?.heldBy?.length) this.notifyHeldChanged();
        return { status: "queued" };
      }
      if (error instanceof BudgetHoldError) {
        if (!original) {
          const queued = this.enqueue(id, raw, from, place, { id: opId, heldBy: error.holds });
          this.notifyHeldChanged();
          return queued;
        }
        return { status: "queued", heldBy: error.holds };
      }
      if (isTransientRunnerError(error)) {
        const runner = this.runnerOf(id);
        if (runner.isConnected?.()) {
          const receipt = await runner
            .request({ name: "operation.status", operationId: opId }, 10_000)
            .catch(() => null);
          if (receipt?.found && receipt.state === "succeeded") {
            if (original?.heldBy?.length) this.notifyHeldChanged();
            return { status: "steered" };
          }
          if (
            receipt &&
            !receipt.found &&
            receipt.instanceId &&
            receipt.instanceId !== runner.instanceId?.()
          ) {
            // Unreachable branch, kept safe.
          }
        }
      }
      if (runnerErrorCode(error) !== "steer_thread_lost") throw toServiceError(error);
      if (!original) {
        this.enqueue(id, raw, from, place);
      } else if (original.heldBy?.length) {
        this.deps.outbox.setHold(id, original.id, { heldBy: null, uncertain: false });
        this.notifyHeldChanged();
      }
      this.flushIfSettled(id);
      return { status: "queued" };
    } finally {
      releaseClaim();
    }
  }

  async interrupt(id: string): Promise<void> {
    const session = this.deps.repo.get(id);
    if (session.role === "agent") {
      const removed = this.deps.outbox.clear(id);
      if (removed.some((m) => (m.heldBy?.length ?? 0) > 0)) this.notifyHeldChanged();
    }
    // Between turns, Stop ends the session's check run: no turn is running to interrupt.
    if (await this.checkRuns?.cancel(id, "stopped")) return;
    await this.runnerOf(id)
      .request({ name: "session.interrupt", sessionId: id })
      .catch((e) => {
        throw toServiceError(e);
      });
  }

  /** "Compact now" as a turn of its own; `./compact` says when it is refused. */
  async compact(id: string, factoryIntent?: string): Promise<CompactSessionResponse> {
    const session = this.deps.repo.get(id);
    assertProjectActive(this.deps.projects, session);
    if (factoryIntent) {
      const previous = await this.readmitFactoryOutbox(id, "compact", factoryIntent);
      if (previous) {
        if (previous.heldBy?.length) return { status: "held", heldBy: previous.heldBy };
        if (previous.awaitingFactoryAdmission) {
          throw conflict(
            "The compaction is still waiting for factory admission",
            "factory_admission",
          );
        }
        return { status: "compacting" };
      }
    }
    const refusal = compactRefusal(session, this.provider(session.provider, id), {
      delivering: this.delivering.has(id) || this.claims.hasSession(id),
      queued: this.deps.outbox.count(id),
      checking: this.checkRuns?.isRunning(id) ?? false,
    });
    if (refusal) throw refusal;
    this.assertModelAllowed({ ...session, model: hostedModel(this.deps.repo, session) });
    const opId = randomUUID();
    const releaseClaim = this.claims.tryClaim(id, opId);
    if (!releaseClaim) {
      throw conflict("A turn is running: compact once it ends.", "turn_running");
    }
    this.delivering.add(id);
    try {
      await startCompaction(
        {
          repo: this.deps.repo,
          launcher: this.deps.launcher,
          runnerOf: (s) => this.runnerOf(s),
          toolKinds: this.deps.toolKinds,
          budgetGate: this.budgetGateFn,
          outbox: this.deps.outbox,
          operationId: opId,
          stillExists: () => {
            const current = this.deps.repo.find(id)?.session;
            return Boolean(
              current && !current.archivedAt && !inArchivedProject(this.deps.projects, current),
            );
          },
        },
        session,
      );
      return { status: "compacting" };
    } catch (error) {
      if (error instanceof BudgetHoldError) {
        const from = factoryIntent ? "factory" : "user";
        this.deps.outbox.push(
          id,
          { text: "", attachments: [], from, ...(factoryIntent ? { factoryIntent } : {}) },
          from,
          { id: opId, kind: "compact", orderKey: this.nextOrder(), heldBy: error.holds },
        );
        this.notifyHeldChanged();
        return { status: "held", heldBy: error.holds };
      }
      if (error instanceof UncertainOperationError) {
        this.deps.outbox.push(id, { text: "", attachments: [], from: "user" }, "user", {
          id: opId,
          kind: "compact",
          orderKey: this.nextOrder(),
          uncertain: true,
        });
        return { status: "compacting" };
      }
      throw error;
    } finally {
      this.delivering.delete(id);
      releaseClaim();
      // Messages that arrived meanwhile go once the compaction is over (or didn't start).
      const head = this.deps.outbox.peek?.(id);
      if (head && !head.heldBy?.length && !head.uncertain) this.flushIfSettled(id);
    }
  }

  /** Answer a question or approval; `by` is who answered a question (the user or the PM). */
  async respond(id: string, req: RespondRequest, by: Answerer = "user"): Promise<void> {
    this.deps.repo.get(id);
    // Questions asked through Agent Rishi's ask_user tool are answered here, not by the provider.
    if (await this.deps.questions.respond(id, req.requestId, req.response, by)) return;
    noteResponse(id, req.requestId);
    noteResponse(id, req.requestId);
    await this.runnerOf(id)
      .request({
        name: "session.respond",
        sessionId: id,
        requestId: req.requestId,
        response: req.response,
      })
      .catch((e) => {
        throw toServiceError(e);
      });
    const resolution: JsonValue =
      req.response.kind === "approval"
        ? { decision: req.response.decision, decidedBy: req.response.decidedBy ?? "user" }
        : req.response.kind === "answer"
          ? { answers: req.response.answers, decidedBy: by }
          : { status: "cancelled" };
    this.deps.inbox.closeForRequest(id, req.requestId, resolution);
  }

  /**
   * Stop a session: drop its queued messages, revoke its MCP tokens, dismiss its open questions
   * and end its provider process. A session that already finished (completed, failed) keeps
   * its status.
   */
  async stop(id: string, opts?: { preserveRoleQueue?: boolean }): Promise<Session> {
    const found = this.deps.repo.find(id);
    if (!found) this.missing(id);
    const session = found.session;
    const cleared = opts?.preserveRoleQueue ? [] : this.deps.outbox.clear(id);
    const hadHeld =
      cleared.some((m) => (m.heldBy?.length ?? 0) > 0) ||
      Boolean(found.startMeta?.pending?.heldBy?.length);
    this.holds.release(id);
    // First, whatever the runner answers: an agent it can't end has no Agent Rishi tools left. A
    // failed session's go here too, since the lifecycle doesn't revoke them.
    this.deps.tokens.revokeSession(id);
    this.deps.inbox.dismissRequestsForSession(id, "session stopped");
    if (session.status !== "queued" && session.status !== "created") {
      try {
        await this.runnerOf(id).request({ name: "session.stop", sessionId: id }, 15_000);
      } catch (error) {
        const code = runnerErrorCode(error);
        if (code !== "unknown_session" && code !== "runner_unavailable")
          throw toServiceError(error);
      }
    }
    if (session.status === "queued") {
      this.deps.repo.setStartMeta(id, (m) =>
        m ? { ...m, queuedBehind: [], pending: null } : fallbackMeta(),
      );
    }
    // Opened while the runner stopped it (§8.3): resuming mints a new token.
    this.deps.tokens.revokeSession(id);
    const updated = this.deps.repo.update(id, (s) =>
      FINISHED.has(s.status) ? s : { ...s, status: "stopped", endedAt: new Date().toISOString() },
    );
    if (hadHeld) this.notifyHeldChanged();
    return updated;
  }

  /**
   * Stop a session whose queued messages move on to another session (a role moved to another
   * provider, `RoleSessions`): they are returned instead of dropped. They leave the queue
   * before anything is awaited, so no delivery can send one to the session being stopped, and a
   * message that arrives meanwhile is queued (`retiring`) and returned with them; if the stop
   * fails they go back in their places.
   */
  async stopKeepingQueue(id: string): Promise<QueuedMessage[]> {
    const taken = this.deps.outbox.clear(id);
    this.retiring.add(id);
    try {
      await this.stop(id);
    } catch (error) {
      this.retiring.delete(id);
      this.restoreQueued(taken);
      this.flushIfSettled(id);
      throw error;
    }
    this.retiring.delete(id);
    // Whatever was queued while the runner stopped it.
    return [...taken, ...this.deps.outbox.clear(id)];
  }

  roleQueue(id: string): QueuedMessage[] {
    return this.deps.outbox.list(id);
  }

  adoptRoleQueue(
    from: string,
    to: string,
    replay?: Pick<QueuedMessage, "input" | "from"> & { id: string },
  ): void {
    const first = replay && {
      ...replay,
      sessionId: to,
      createdAt: this.deps.outbox.reserve(),
      input: { ...replay.input, budgetSourceSessionId: from },
    };
    this.deps.outbox.moveRoleQueue(from, to, () => this.nextOrder(), first);
    this.flushIfSettled(to);
  }

  /** Persist the automation's message before it can be handed to the runner. */
  queueAutomationMessage(id: string, input: UserInput, runId: string): QueuedMessage {
    const previous = this.deps.outbox.locate(runId);
    if (previous) return previous;
    const session = this.deps.repo.get(id);
    const meta = this.deps.repo.find(id)?.startMeta;
    const heldBy =
      meta?.roleReplacement?.heldBy ??
      meta?.pending?.heldBy ??
      this.budgetHolds(sessionBudgetTarget(session));
    const message = this.deps.outbox.push(
      id,
      {
        ...this.externalize(session, input),
        automationIntent: runId,
      },
      "automation",
      { id: runId, orderKey: this.nextOrder(), heldBy },
    );
    if (heldBy.length) this.notifyHeldChanged();
    return message;
  }

  automationMessage(runId: string): QueuedMessage | undefined {
    return this.deps.outbox.locate(runId);
  }

  automationMessageDelivered(runId: string): boolean {
    return this.deps.outbox.wasDelivered(runId);
  }

  automationMessageWithdrawn(runId: string): boolean {
    return this.deps.outbox.wasWithdrawn(runId);
  }

  cancelAutomationMessage(runId: string): void {
    const message = this.deps.outbox.locate(runId);
    if (!message || this.deps.outbox.isInFlight(runId)) return;
    this.deps.outbox.remove(message, "dropped");
    this.notifyHeldChanged();
    this.notifyReleaseDue(message.sessionId);
  }

  /** Put messages taken with `stopKeepingQueue` back in their session's queue, in their places. */
  restoreQueued(messages: QueuedMessage[]): void {
    for (const message of messages) this.deps.outbox.restore(message);
  }

  /**
   * Queue messages taken from another session (`stopKeepingQueue`) for this one, in their
   * order and each with its sender. They are delivered like any queued message.
   */
  adoptQueued(
    id: string,
    messages: (Pick<QueuedMessage, "input" | "from"> & Partial<QueuedMessage>)[],
  ): void {
    for (const message of messages) {
      this.deps.outbox.push(id, message.input, message.from, {
        orderKey: this.nextOrder(),
        ...(message.id
          ? {
              id: message.id,
              heldBy: message.heldBy,
              uncertain: message.uncertain,
              kind: message.kind,
            }
          : {}),
      });
    }
    if (messages.length > 0) this.flushIfSettled(id);
  }

  /**
   * Send the next queued message once no turn is running (idle, or after a failed or
   * interrupted turn). The message remains durable until accepted. If delivery fails, delivery
   * pauses (`OutboxHolds`); only an error that is not a runner restart fails the session. A
   * turn still running on the runner is no error: the message waits for its end.
   */
  factoryOutboxHead(id: string): QueuedMessage | undefined {
    const op = this.deps.outbox.peek(id);
    return op?.from === "factory" && op.input.factoryIntent ? op : undefined;
  }

  pruneFactoryOutbox(id: string, keep: (intent: string) => boolean): void {
    let removed = false;
    for (const op of this.deps.outbox.list(id)) {
      const intent = op.input.factoryIntent;
      if (op.from !== "factory" || !intent || keep(intent) || this.deps.outbox.isInFlight(op.id)) {
        continue;
      }
      this.deps.outbox.remove(op, "dropped");
      removed = true;
    }
    if (removed) {
      this.notifyHeldChanged();
      this.notifyReleaseDue(id);
    }
  }

  factoryOutboxPending(id: string, intent: string, prefix = false): boolean {
    return this.deps.outbox
      .list(id)
      .some(
        (op) =>
          op.from === "factory" &&
          Boolean(op.input.factoryIntent) &&
          (prefix ? op.input.factoryIntent?.startsWith(intent) : op.input.factoryIntent === intent),
      );
  }

  private async readmitFactoryOutbox(
    id: string,
    kind: "message" | "compact",
    intent: string,
    text?: string,
    beforeDispatch?: () => void,
  ): Promise<(SendMessageResponse & { awaitingFactoryAdmission?: boolean }) | undefined> {
    const parked = this.deps.outbox
      .list(id)
      .find(
        (op) =>
          op.from === "factory" &&
          op.input.factoryIntent === intent &&
          (op.kind ?? "message") === kind,
      );
    if (!parked) return undefined;
    if (
      text !== undefined &&
      text !== parked.input.text &&
      !this.deps.outbox.isInFlight(parked.id) &&
      !parked.uncertain &&
      !this.claims.hasSession(id)
    ) {
      this.deps.outbox.edit(parked, text);
    }
    await this.flushOutbox(id, parked.id, beforeDispatch);
    const current = this.deps.outbox.get(id, parked.id);
    return current
      ? {
          status: "queued",
          heldBy: current.heldBy ?? parked.heldBy,
          awaitingFactoryAdmission: true,
        }
      : { status: "sent" };
  }

  /** Pause queued dispatch on one runner until its receipts and orphaned turns are reconciled. */
  beginRecovery(runner: RunnerPort): () => void {
    this.recovering.add(runner);
    return () => {
      this.recovering.delete(runner);
    };
  }

  isRecovering(sessionId?: string): boolean {
    return this.recovering.has(sessionId ? this.runnerOf(sessionId) : this.deps.runner);
  }

  queueAnswer(
    id: string,
    requestId: string,
    input: UserInput,
    from: Answerer,
    event: NewEvent,
  ): void {
    const session = this.deps.repo.get(id);
    this.queueOwnedMessage(session, continuationId(id, "answer", requestId), input, from, [event]);
  }

  private queueOwnedMessage(
    session: Session,
    operationId: string,
    input: UserInput,
    from: QueueSender,
    withEvents: NewEvent[] = [],
  ): QueuedMessage | undefined {
    const { outbox } = this.deps;
    const existing = outbox.get(session.id, operationId);
    if (existing || outbox.dequeuedReason(session.id, operationId)) return existing;
    const heldBy = this.deliveryBudgetHolds(session);
    const message = outbox.push(session.id, this.externalize(session, input), from, {
      id: operationId,
      orderKey: this.nextOrder(),
      heldBy,
      withEvents,
    });
    if (heldBy.length) this.notifyHeldChanged();
    if (!this.isRecovering(session.id)) this.flushIfSettled(session.id);
    return message;
  }

  /** The timer and Inbox Retry share a queue operation for the same failed turn. */
  async retryContinuation(
    id: string,
    input: UserInput,
    turnId?: string,
    itemId?: string,
    from: QueueSender = itemId ? "user" : "agent-rishi",
  ): Promise<void> {
    const session = this.deps.repo.get(id);
    const inbox = this.deps.inbox;
    const item = itemId
      ? inbox.find(itemId)
      : inbox.list({ sessionId: id }).find((entry) => entry.kind === "run_failed");
    if (itemId && item?.status !== "open") return;
    const latest = this.deps.repo.latestRootTurnId(session);
    if (turnId && latest !== turnId) return;
    const retryTurn = turnId ?? latest;
    const key =
      retryTurn ?? (item ? JSON.stringify([item.id, inboxAttempts(item)]) : "failed-start");
    const { outbox } = this.deps;
    let operationId = continuationId(id, "retry", key);
    // A declined or withdrawn try is terminal for the timer. A new Inbox click can request
    // another try, without duplicating whichever one is still queued for this turn.
    if (itemId) {
      for (let attempt = 1; outbox.wasWithdrawn(operationId); attempt += 1) {
        operationId = continuationId(id, "retry", JSON.stringify([key, attempt]));
      }
    }
    const continuation: Continuation = {
      kind: "retry",
      turnId: retryTurn,
      ...(item ? { itemId: item.id, itemAttempts: inboxAttempts(item) } : {}),
      ...(itemId ? { manual: true } : {}),
    };
    const queued = this.deps.outbox.get(id, operationId);
    if (
      itemId &&
      queued?.input.continuation?.kind === "retry" &&
      !queued.input.continuation.manual &&
      !this.deps.outbox.isInFlight(operationId)
    ) {
      this.deps.outbox.attachContinuation(queued, continuation);
    }
    const message = this.queueOwnedMessage(session, operationId, { ...input, continuation }, from);
    if (message && !message.heldBy?.length && this.runnerOf(id).isConnected()) {
      await this.flushOutbox(id);
    }
  }

  queueChecksRepair(
    id: string,
    input: UserInput,
    turnId: string,
    threadId: string,
    event: NewEvent,
  ): void {
    const session = this.deps.repo.get(id);
    this.queueOwnedMessage(
      session,
      continuationId(id, "checks", turnId),
      {
        ...input,
        continuation: { kind: "checks", turnId, threadId },
      },
      "agent-rishi",
      [event],
    );
  }

  hasHeldOwnerMessage(id: string): boolean {
    const ownerMessage = this.deps.outbox
      .list(id)
      .find((entry) => entry.from === "user" && !entry.input.continuation);
    return Boolean(
      ownerMessage &&
        (ownerMessage.heldBy?.length || this.deliveryBudgetHolds(this.deps.repo.get(id)).length),
    );
  }

  private continuationIsCurrent(
    session: Session,
    intent: Continuation | undefined,
    checksRound?: number,
  ): boolean {
    if (!intent) return true;
    if (this.deps.repo.latestRootTurnId(session) !== intent.turnId) return false;
    if (intent.kind === "retry") {
      if (intent.manual)
        return Boolean(intent.itemId && this.deps.inbox.find(intent.itemId)?.status === "open");
      return this.deps.settings.get().sessions.autoRetry;
    }
    if (intent.kind === "checks") {
      const checks = session.checks;
      return Boolean(
        checks?.untilPass &&
          !checks.capReached &&
          session.autonomy !== "read_only" &&
          !session.planMode &&
          checksRound !== undefined &&
          checksRound <= checks.maxRounds &&
          (checks.round ?? 0) <= checksRound &&
          !this.hasHeldOwnerMessage(session.id),
      );
    }
    return true;
  }

  async flushOutbox(
    id: string,
    admittedFactoryOp?: string,
    beforeDispatch?: () => void,
  ): Promise<void> {
    if (
      this.holds.isHeld(id) ||
      this.delivering.has(id) ||
      this.retiring.has(id) ||
      this.isRecovering(id)
    )
      return;
    const next = this.deps.outbox.peek(id);
    if (!next || this.deps.outbox.isInFlight(next.id) || next.uncertain) return;
    const factoryOwned = next.from === "factory" && Boolean(next.input.factoryIntent);
    const automationOwned = next.from === "automation" && Boolean(next.input.automationIntent);
    if (admittedFactoryOp ? next.id !== admittedFactoryOp : factoryOwned || automationOwned) return;
    const session = this.deps.repo.get(id);
    if (
      !FLUSHABLE.has(session.status) ||
      isArchivedRoleSession(session) ||
      this.deps.repo.find(id)?.startMeta?.roleReplacement
    )
      return;
    // Its project was archived while the message waited: it stays queued, undelivered.
    if (inArchivedProject(this.deps.projects, session)) return;
    const dispatched = this.deps.repo.find(id)?.startMeta?.dispatched;
    // The same runner can safely deduplicate a lost reply. A different runner must reconcile
    // the previous receipt before it can take over this message.
    if (
      dispatched?.messageId === next.id &&
      dispatched.runnerInstanceId &&
      dispatched.runnerInstanceId !== this.runnerOf(id).instanceId?.()
    )
      return;
    if (!this.continuationIsCurrent(session, next.input.continuation, next.input.checksRound)) {
      this.deps.outbox.remove(next, "dropped");
      if (next.heldBy?.length) this.notifyHeldChanged();
      this.notifyReleaseDue(id);
      this.flushIfSettled(id);
      return;
    }
    const holds = this.deliveryBudgetHolds(session, next.input.budgetSourceSessionId);
    if (holds.length > 0) {
      this.deps.outbox.setHold(id, next.id, { heldBy: holds, uncertain: false });
      this.notifyHeldChanged();
      return;
    }
    const releaseClaim = this.claims.tryClaim(id, next.id);
    if (!releaseClaim) return;
    const wasHeld = Boolean(next.heldBy?.length);
    if (wasHeld && !factoryOwned && !automationOwned) {
      this.deps.outbox.setHold(id, next.id, { heldBy: null, uncertain: false });
      this.notifyHeldChanged();
    }
    this.deps.outbox.claim(next);
    try {
      if (next.kind === "compact") {
        const ran = await this.deliverQueuedCompaction(session, next);
        if (!ran) return;
      } else {
        const {
          factoryIntent: _intent,
          automationIntent: _owner,
          continuation,
          budgetSourceSessionId,
          ...input
        } = next.input;
        await this.sendNow(session, { ...input, deliveryId: next.id }, next.from, {
          operationId: next.id,
          messageId: next.id,
          budgetSourceSessionId,
          beforeDispatch,
          stillExists: () =>
            Boolean(this.deps.outbox.get(id, next.id)) &&
            (!continuation ||
              this.continuationIsCurrent(this.deps.repo.get(id), continuation, input.checksRound)),
        });
      }
      if (this.deps.outbox.get(id, next.id)) this.deps.outbox.remove(next, "sent");
      if (wasHeld && (factoryOwned || automationOwned)) this.notifyHeldChanged();
    } catch (error) {
      if (error instanceof OperationWithdrawnError) {
        const current = this.deps.outbox.get(id, next.id);
        if (
          current &&
          !this.continuationIsCurrent(
            this.deps.repo.get(id),
            current.input.continuation,
            current.input.checksRound,
          )
        ) {
          this.deps.outbox.remove(current, "dropped");
          if (current.heldBy?.length) this.notifyHeldChanged();
        }
        return;
      }
      if (error instanceof BudgetHoldError) {
        if (this.deps.outbox.get(id, next.id)) {
          this.deps.outbox.setHold(id, next.id, { heldBy: error.holds, uncertain: false });
          this.notifyHeldChanged();
        }
        return;
      }
      if (error instanceof UncertainOperationError) {
        if (this.deps.outbox.get(id, next.id)) {
          this.deps.outbox.setHold(id, next.id, { heldBy: null, uncertain: true });
        }
        return;
      }
      // An accepted delivery can be journaled even if its command response was lost.
      if (!this.deps.outbox.get(id, next.id)) return;
      if (isTurnRunningError(error)) {
        this.flushIfSettled(id);
        return;
      }
      const transient = isTransientRunnerError(error);
      this.holds.hold(id, transient);
      if (!transient && session.status !== "failed") {
        this.deps.launcher.fail(id, `send-${Date.now()}`, error);
      }
    } finally {
      this.deps.outbox.release(next);
      releaseClaim();
      if (this.deps.outbox.count(id) > 0) this.notifyReleaseDue(id);
    }
  }

  /** A runner is ready again: retry the paused deliveries of its sessions (§4.2). */
  releaseOutboxes(which?: (sessionId: string) => boolean): void {
    this.holds.releaseAll(which);
  }

  /** A turn is on its way to the runner for this session (sent, the runner hasn't answered). */
  isDelivering(id: string): boolean {
    return this.delivering.has(id);
  }

  /**
   * Re-open a session whose turn was cut off by a runner restart and tell the agent to carry
   * on (§4.2). Resumes through the provider's resume token. A message already on its way
   * re-opens it (a PM or the factory wrote to it first), so nothing is sent: a second resume
   * would open the conversation twice.
   */
  async continueAfterRestart(id: string, text: string): Promise<void> {
    if (this.delivering.has(id) || this.claims.hasSession(id)) return;
    const session = this.deps.repo.get(id);
    if (isArchivedRoleSession(session) || session.archivedAt) return;
    const input: UserInput = { text, attachments: [], from: "agent-rishi" };
    if (this.budgetEnforced()) {
      const turnId = this.deps.repo.latestRootTurnId(session);
      this.queueOwnedMessage(
        session,
        continuationId(id, "restart", turnId ?? "start"),
        {
          ...input,
          continuation: { kind: "restart", turnId },
        },
        "agent-rishi",
      );
      this.deps.repo.update(id, (current) =>
        current.status === "running" || current.status === "waiting"
          ? { ...current, status: "interrupted" }
          : current,
      );
      return;
    }
    if (inArchivedProject(this.deps.projects, session)) return;
    const opId = randomUUID();
    const releaseClaim = this.claims.tryClaim(id, opId);
    if (!releaseClaim) return;
    try {
      await this.sendNow(session, input, "agent-rishi", { operationId: opId });
    } catch (error) {
      if (error instanceof BudgetHoldError) {
        this.enqueue(id, input, "agent-rishi", undefined, { id: opId, heldBy: error.holds });
        this.notifyHeldChanged();
        return;
      }
      if (error instanceof UncertainOperationError) {
        this.enqueue(id, input, "agent-rishi", undefined, { id: opId, uncertain: true });
        return;
      }
      throw error;
    } finally {
      releaseClaim();
    }
  }

  sessionsWithQueuedMessages(): string[] {
    return this.deps.outbox.sessionsWithMessages();
  }

  hasPendingPmProbe(id: string, body: string): boolean {
    return this.deps.outbox
      .list(id)
      .some(
        (message) =>
          message.from === "orchestrator" &&
          !message.input.relayedForUser &&
          message.input.attachments.length === 0 &&
          message.input.text.replace(
            /^Status probe from the orchestrator \(ask [0-9a-f]{8}\):\n/,
            "",
          ) === body &&
          message.input.text.startsWith("Status probe from the orchestrator (ask "),
      );
  }

  hasOutbox(id: string): boolean {
    return this.deps.outbox.count(id) > 0;
  }

  /**
   * Drop a session's queued messages from one sender (the factory withdrawing requests that no
   * longer apply). A message already taken out for delivery is gone from the queue and stays sent.
   * Returns how many were dropped.
   */
  dropQueued(id: string, from: QueueSender): number {
    const mine = this.deps.outbox
      .list(id)
      .filter((m) => m.from === from && !this.deps.outbox.isInFlight(m.id));
    for (const m of mine) this.deps.outbox.remove(m, "dropped");
    if (mine.length > 0) {
      if (mine.some((m) => (m.heldBy?.length ?? 0) > 0)) this.notifyHeldChanged();
      this.notifyReleaseDue(id);
    }
    return mine.length;
  }

  // ---------------------------------------------------------------- internals

  /**
   * Start a turn. Marks the session `delivering` before anything is awaited; messages queued
   * meanwhile are delivered once it is settled again (`flushIfSettled`).
   */
  private async sendNow(
    session: Session,
    raw: UserInput,
    from: QueueSender,
    opts?: {
      operationId?: string;
      messageId?: string;
      stillExists?: () => boolean;
      beforeDispatch?: () => void;
      budgetSourceSessionId?: string;
    },
  ): Promise<void> {
    const initialHolds = this.deliveryBudgetHolds(session, opts?.budgetSourceSessionId);
    if (initialHolds.length > 0) throw new BudgetHoldError(initialHolds);
    this.delivering.add(session.id);
    const previousChecks = session.checks;
    try {
      // A new message takes over from a check run; the loop's own message comes after its run.
      await this.checkRuns?.cancel(session.id, "superseded");
      this.countChecksRound(session.id, raw, from);
      const decorated = this.inputDecorator?.(session, raw, from) ?? { input: raw };
      try {
        await this.deliver(session, this.forRunner(session, decorated.input), opts);
      } catch (error) {
        decorated.failed?.(error);
        throw error;
      }
      decorated.delivered?.();
    } catch (error) {
      if (error instanceof BudgetHoldError || error instanceof OperationWithdrawnError) {
        if (previousChecks !== undefined) {
          this.deps.repo.update(session.id, (s) =>
            s.checks !== previousChecks ? { ...s, checks: previousChecks } : s,
          );
        }
      }
      throw error;
    } finally {
      this.delivering.delete(session.id);
      // The turn may have ended before the runner's answer: the flush its end triggered found
      // this delivery in flight and skipped, so nothing else would send what queued up.
      const head = this.deps.outbox.peek(session.id);
      if (head && !head.heldBy?.length && !head.uncertain) this.flushIfSettled(session.id);
    }
  }

  /** The checks loop's round count follows a message on its way to the session (`roundAfter`). */
  private countChecksRound(id: string, input: UserInput, from: QueueSender): void {
    const round = roundAfter(input, from);
    if (round === undefined) return;
    this.deps.repo.update(id, (s) => {
      const checks = s.checks && withRound(s.checks, round);
      return checks && checks !== s.checks ? { ...s, checks } : s;
    });
  }

  /**
   * Deliver the queue on the next tick if no turn is running: after a delivery (its turn may
   * already be over) or a refusal because a turn was running (that turn may have ended before
   * the refusal was handled). Otherwise the end of the turn delivers it (`SessionLifecycle`).
   * It runs after the caller's error handling, so a delivery pause (`OutboxHolds`) set there
   * still applies.
   */
  private flushIfSettled(id: string): void {
    const status = this.deps.repo.find(id)?.session.status;
    if (!status || !FLUSHABLE.has(status)) return;
    setImmediate(() => void this.flushOutbox(id).catch(() => undefined));
  }

  private replayBudgetHolds(sourceId?: string): BudgetHold[] {
    const source = sourceId ? this.deps.repo.find(sourceId)?.session : undefined;
    return source
      ? this.budgetHolds(sessionBudgetTarget(source)).filter((hold) => hold.sessionId === source.id)
      : [];
  }

  private deliveryBudgetHolds(session: Session, sourceId?: string): BudgetHold[] {
    return [...this.budgetHolds(sessionBudgetTarget(session)), ...this.replayBudgetHolds(sourceId)];
  }

  /** Hand a turn's input to the runner, resuming the session when it no longer hosts it. */
  private async deliver(
    session: Session,
    input: UserInput,
    opts?: {
      operationId?: string;
      messageId?: string;
      stillExists?: () => boolean;
      beforeDispatch?: () => void;
      budgetSourceSessionId?: string;
    },
  ): Promise<void> {
    // The profile may have changed since the session started: no new turn on a model it refuses.
    this.assertModelAllowed(this.deps.repo.get(session.id));
    const runner = this.runnerOf(session.id);
    // A process that holds a key it may not use any more takes no turn: it opens again instead.
    if (this.turnHooks.staleKey?.(session)) await closeHosted(runner, session.id);
    const notApplied = await applyPendingConfig(this.deps.repo, runner, session);
    if (notApplied) {
      // The turn would run on the model the runner still has: it must be allowed too.
      const current = this.deps.repo.get(session.id);
      this.assertModelAllowed({ ...current, model: hostedModel(this.deps.repo, current) });
    }
    if (opts?.stillExists && !opts.stillExists()) throw new OperationWithdrawnError();
    const preHolds = this.deliveryBudgetHolds(
      this.deps.repo.get(session.id),
      opts?.budgetSourceSessionId,
    );
    if (preHolds.length > 0) throw new BudgetHoldError(preHolds);
    const previous = session.status;
    const previousEndedAt = session.endedAt;
    const previousArchivedAt = session.archivedAt ?? null;
    const operationId = opts?.operationId ?? randomUUID();
    const resumedDelivery = opts?.messageId
      ? { messageId: opts.messageId, previousStatus: previous }
      : undefined;
    const beforeResume = () => {
      if (opts?.stillExists && !opts.stillExists()) throw new OperationWithdrawnError();
      const holds = this.replayBudgetHolds(opts?.budgetSourceSessionId);
      if (holds.length) throw new BudgetHoldError(holds);
      opts?.beforeDispatch?.();
    };
    // Messaging an archived agent session brings it back; an archived role session never gets
    // here (`send` refuses it) and would stay archived.
    this.deps.repo.update(session.id, (s) => ({
      ...s,
      status: "running",
      endedAt: null,
      archivedAt: s.role === "agent" ? null : (s.archivedAt ?? null),
    }));
    const restorePrevious = () => {
      this.deps.repo.update(session.id, (s) =>
        s.status === "running"
          ? {
              ...s,
              status: previous,
              endedAt: previousEndedAt,
              archivedAt: previousArchivedAt,
            }
          : s,
      );
    };
    try {
      // Cleanup removed the worktree (§9), or a container session's start failed and took its
      // container with it: make it again, then resume through the provider.
      if (session.worktreeRemovedAt || this.needsSandbox(session)) {
        await this.deps.launcher.resume(
          this.deps.repo.get(session.id),
          input,
          operationId,
          beforeResume,
          resumedDelivery,
        );
        return;
      }
      try {
        const send = (toolKindsDigest: string | undefined) => {
          if (opts?.stillExists && !opts.stillExists()) throw new OperationWithdrawnError();
          const current = this.deps.repo.get(session.id);
          const lateHolds = this.deliveryBudgetHolds(current, opts?.budgetSourceSessionId);
          if (lateHolds.length > 0) throw new BudgetHoldError(lateHolds);
          opts?.beforeDispatch?.();
          recordDispatched(this.deps.repo, session.id, {
            operationId,
            kind: "message",
            ...(opts?.messageId ? { messageId: opts.messageId } : {}),
            runnerInstanceId: runner.instanceId?.() ?? null,
            dispatchedAt: new Date().toISOString(),
            turnsBefore: this.deps.repo.turnCount(session.id),
            previousStatus: previous,
          });
          return runner.request({
            name: "session.send",
            operationId,
            sessionId: session.id,
            input,
            ...(toolKindsDigest ? { toolKindsDigest } : {}),
          });
        };
        if (this.deps.toolKinds) await this.deps.toolKinds.run(runner, send);
        else await send(undefined);
        const queued = opts?.messageId && this.deps.outbox.get(session.id, opts.messageId);
        if (queued) this.deps.outbox.remove(queued, "sent");
        clearDispatched(this.deps.repo, session.id, operationId);
      } catch (error) {
        if (
          error instanceof BudgetHoldError ||
          error instanceof OperationWithdrawnError ||
          error instanceof UncertainOperationError
        ) {
          clearDispatched(this.deps.repo, session.id, operationId);
          throw error;
        }
        if (runnerErrorCode(error) === "unknown_session") {
          clearDispatched(this.deps.repo, session.id, operationId);
          await this.deps.launcher.resume(
            this.deps.repo.get(session.id),
            input,
            operationId,
            beforeResume,
            resumedDelivery,
          );
          return;
        }
        if (isTransientRunnerError(error) && runner.isConnected?.()) {
          const reconciled = await reconcileOperation(
            { repo: this.deps.repo, outbox: this.deps.outbox },
            session.id,
            runner,
          );
          if (
            reconciled.resolved &&
            (reconciled.outcome === "succeeded" || reconciled.outcome === "running")
          ) {
            return;
          }
          if (reconciled.resolved && reconciled.outcome === "uncertain") {
            throw new UncertainOperationError();
          }
        } else if (!isTransientRunnerError(error)) {
          clearDispatched(this.deps.repo, session.id, operationId);
        }
        throw error;
      }
    } catch (error) {
      if (
        error instanceof BudgetHoldError ||
        error instanceof OperationWithdrawnError ||
        error instanceof UncertainOperationError
      ) {
        restorePrevious();
        throw error;
      }
      // Refused because the provider is running a turn: the session is running, so it stays so
      // and that turn's end delivers what waits. Anything else: back to how it was.
      if (!isTurnRunningError(error)) {
        restorePrevious();
      }
      throw toServiceError(error);
    }
  }

  /** Queue a message; `at` is a place reserved for it earlier (`Outbox.reserve`). */
  private enqueue(
    id: string,
    input: UserInput,
    from: QueueSender,
    at?: string,
    opts?: { id?: string; heldBy?: BudgetHold[]; uncertain?: boolean },
  ): SendMessageResponse {
    const session = this.deps.repo.get(id);
    this.deps.outbox.push(id, this.externalize(session, input), from, {
      ...(at ? { at } : {}),
      ...(opts?.id ? { id: opts.id } : {}),
      orderKey: this.nextOrder(),
      ...(opts?.heldBy ? { heldBy: opts.heldBy } : {}),
      ...(opts?.uncertain !== undefined ? { uncertain: opts.uncertain } : {}),
    });
    return { status: "queued", ...(opts?.heldBy?.length ? { heldBy: opts.heldBy } : {}) };
  }

  /** Pasted images and files saved as artifacts: the form Agent Rishi stores (queued messages). */
  private externalize(session: Session, input: UserInput): UserInput {
    return this.deps.artifacts.externalizeAttachments(input, {
      sessionId: session.id,
      projectId: session.projectId,
    });
  }

  /**
   * Input handed to the runner: artifacts resolved to the file paths providers read, only the
   * session's own (and its project's shared ones, from a conflicting start).
   */
  private forRunner(session: Session, input: UserInput): UserInput {
    return this.deps.artifacts.resolveAttachments(this.externalize(session, input), {
      sessionId: session.id,
      projectId: session.projectId,
    });
  }

  private launchInBackground(
    id: string,
    input: UserInput | undefined,
    workspace: WorkspaceRequest,
    fork?: LaunchFork,
    extra?: {
      storedInput?: UserInput;
      operationId?: string;
      orderKey?: number;
      routable?: RoutableStart;
      factoryOwned?: PendingStart["factoryOwned"];
      roleOwned?: PendingStart["roleOwned"];
      automationOwned?: true;
      triageItemId?: string;
      beforeDispatch?: (session: Session) => void;
    },
  ): Promise<void> {
    const session = this.deps.repo.get(id);
    const prepared = input ? this.forRunner(session, input) : undefined;
    const promise = this.deps.launcher
      .launch(id, {
        input: prepared,
        ...(extra?.storedInput ? { storedInput: extra.storedInput } : {}),
        workspace,
        ...(fork ? { fork } : {}),
        ...(extra?.operationId ? { operationId: extra.operationId } : {}),
        ...(extra?.orderKey !== undefined ? { orderKey: extra.orderKey } : {}),
        ...(extra?.routable ? { routable: extra.routable } : {}),
        ...(extra?.factoryOwned ? { factoryOwned: extra.factoryOwned } : {}),
        ...(extra?.roleOwned ? { roleOwned: extra.roleOwned } : {}),
        ...(extra?.automationOwned ? { automationOwned: extra.automationOwned } : {}),
        ...(extra?.triageItemId ? { triageItemId: extra.triageItemId } : {}),
        ...(extra?.beforeDispatch ? { beforeDispatch: extra.beforeDispatch } : {}),
      })
      .finally(() => this.launching.delete(id));
    this.launching.set(id, promise);
    return promise;
  }

  /** A session of a `docker` project that has no container (its start failed). */
  private needsSandbox(session: Session): boolean {
    const sandboxes = this.deps.sandboxes;
    if (!sandboxes || !session.projectId || session.runnerId) return false;
    try {
      return sandboxes.wants(session, this.deps.projects.get(session.projectId));
    } catch {
      return false;
    }
  }

  /** The runner that hosts this session (`sessions.runnerId`, else the home runner). */
  private runnerOf(sessionId: string): RunnerPort {
    return runnerForSession(this.deps, sessionId);
  }

  /** A provider as loaded by the session's runner, or the home runner's without a session. */
  private provider(id: string, sessionId?: string): ProviderInfo | undefined {
    const runner = sessionId ? this.runnerOf(sessionId) : this.deps.runner;
    return runner.providers().find((p) => p.id === id);
  }

  /**
   * A start on an API-key connection (`docs/foundation.md` §4): the connection must be
   * verified, its CLI loaded, and the model one it lists (its first when none is named). Null
   * for a start on a CLI's own sign-in.
   */
  private connectionStart(
    req: StartSessionRequest,
  ): { connectionId: string; provider: string; model: string } | null {
    if (!req.connectionId) return null;
    if (!this.deps.connections) {
      throw badRequest("Connections aren't available here", "connections_unavailable");
    }
    const c = this.deps.connections.get(req.connectionId);
    if (c.level !== "verified") {
      throw badRequest(
        `${c.name} isn't verified yet. Check it or one of its models in Settings › Connections.`,
        "connection_not_verified",
      );
    }
    const provider = connectionHarness(c.provider);
    if (req.provider && req.provider !== "auto" && req.provider !== provider) {
      throw badRequest(
        `${c.name} runs in ${provider}, not ${req.provider}`,
        "connection_provider_mismatch",
      );
    }
    const available = this.deps.runner.providers().map((p) => p.id);
    if (this.deps.runner.isConnected() && !available.includes(provider)) {
      throw badRequest(
        `${c.name} runs in ${provider}, which isn't installed or loaded on this computer`,
        "unknown_provider",
      );
    }
    const model = req.model ?? c.models[0]?.id;
    if (!model || !c.models.some((m) => m.id === model)) {
      throw badRequest(
        model ? `${c.name} doesn't list the model ${model}` : `${c.name} lists no models yet`,
        "connection_model_unknown",
      );
    }
    return { connectionId: c.id, provider, model };
  }

  private resolveProvider(req: StartSessionRequest, projectDefault: string | null): string {
    const available = this.deps.runner.providers().map((p) => p.id);
    const connected = this.deps.runner.isConnected();
    if (req.provider && req.provider !== "auto") {
      if (connected && !available.includes(req.provider)) {
        throw badRequest(
          `Provider ${req.provider} is not available. Loaded providers: ${available.join(", ") || "none"}`,
          "unknown_provider",
        );
      }
      return req.provider;
    }
    const configured = this.configuredProvider(req.role, projectDefault);
    if (configured) return configured;
    return autoOrder(available)[0] ?? "claude";
  }

  /**
   * The provider that settings name for a role's new sessions: the project's default, else the
   * role's (`settings.providers.<role>`). Null when both leave it to Auto, or name a provider
   * the connected runner doesn't have.
   */
  configuredProvider(role: Session["role"], projectDefault: string | null): string | null {
    const available = this.deps.runner.providers().map((p) => p.id);
    const connected = this.deps.runner.isConnected();
    const roleDefault = this.deps.settings.get().providers[role].provider;
    for (const choice of [projectDefault, roleDefault === "auto" ? null : roleDefault]) {
      if (choice && (!connected || available.includes(choice))) return choice;
    }
    return null;
  }

  /**
   * The role's routing (§6) for a start left to settings: no provider (or Auto), connection or
   * model named, and no usable project default. Each choice is also held to what the start
   * itself would refuse (a container project, Read-only, plan mode), so it is passed over with
   * the reason rather than refusing the start. Null: nothing to route (an empty list, or a
   * start that names its own choice).
   */
  /**
   * How a start of the role left to settings would be routed now (F8b): null when it wouldn't
   * be routed (an empty list, or a usable project default); else its choice, or why none can be
   * used. For a role's switch at its usage limit and its way back up its list (role sessions
   * start with Auto autonomy), and for the factory's agents before they start.
   */
  routeCheck(
    role: "orchestrator" | "pm" | "agent",
    projectId: string | null,
    autonomy?: StartSessionRequest["autonomy"],
  ): RouteCheck | null {
    let project: ReturnType<ProjectService["get"]> | null = null;
    try {
      project = role !== "orchestrator" && projectId ? this.deps.projects.get(projectId) : null;
    } catch {
      return null;
    }
    if (role === "pm" && !project) return null;
    try {
      const routed = this.routeStart({ role, autonomy }, project);
      return routed ? { routed } : null;
    } catch (error) {
      return {
        refused: errorMessage(error),
        ...(error instanceof RouteBudgetHeldError ? { heldByBudget: true as const } : {}),
      };
    }
  }

  private routeStart(
    req: Pick<
      StartSessionRequest,
      "role" | "provider" | "connectionId" | "model" | "autonomy" | "planMode"
    >,
    project: ReturnType<ProjectService["get"]> | null,
  ): Routed | null {
    if (!this.deps.routing) return null;
    if (req.provider && req.provider !== "auto") return null;
    if (req.connectionId || req.model !== undefined) return null;
    const budget = (source: ModelSource): BudgetHold[] =>
      this.budgetHolds({
        projectId: project?.id ?? null,
        role: req.role,
        connection: source,
        sessionId: null,
      });
    // The project's default comes first, but only when it can take the work now: one at its
    // usage limit (or signed out, or stopped by a budget) is passed over to the list.
    const projectDefault = project ? projectDefaultProvider(project) : null;
    if (
      projectDefault &&
      this.configuredProvider(req.role, projectDefault) === projectDefault &&
      this.deps.routing.ready(projectDefault) &&
      budget(`sign-in:${projectDefault}`).length === 0
    ) {
      return null;
    }
    const settings = this.deps.settings.get();
    const autonomy = req.autonomy ?? project?.autonomy ?? settings.autonomy.default;
    return this.deps.routing.route(
      req.role,
      (t) => {
        // A provider that can't enforce the owner's tool kinds runs nothing while any are declared.
        const info = this.provider(t.provider);
        if (
          (this.deps.toolKinds?.rules().length ?? 0) > 0 &&
          info &&
          !info.capabilities.toolKinds
        ) {
          return "It can't make the MCP tools you declared kinds for ask you first";
        }
        try {
          this.deps.sandboxes?.assertStartable(req.role, project, this.provider(t.provider));
          this.assertReadOnlySupported(req.role, t.provider, autonomy);
          if (req.planMode) this.assertPlanModeSupported(req.role, t.provider);
          // A connection runs only on a runner that can open one (the launcher refuses it there).
          if (
            t.connectionId &&
            this.deps.runner.isConnected() &&
            this.deps.runner.apiConnections?.() !== true
          ) {
            return "The runner is too old to run a session on an API-key connection";
          }
          return null;
        } catch (error) {
          return errorMessage(error);
        }
      },
      budget,
    );
  }

  private buildSession(
    req: StartSessionRequest,
    project: ReturnType<ProjectService["get"]> | null,
    work: { purpose: string; workKey: string; scope: Session["scope"]; queued: boolean },
    routed: Routed | null = null,
    placeholderRoute = false,
  ): Session {
    const settings = this.deps.settings.get();
    const now = new Date().toISOString();
    // A routed start runs on the choice exactly: its model as it is (null: the CLI's own
    // default, never the role's), and the CLI's own effort.
    const target = routed?.target ?? null;
    const connection = target
      ? target.connectionId
        ? {
            connectionId: target.connectionId,
            provider: target.provider,
            model: target.model ?? "",
          }
        : null
      : placeholderRoute
        ? null
        : this.connectionStart(req);
    const provider =
      target?.provider ??
      connection?.provider ??
      this.resolveProvider(req, project ? projectDefaultProvider(project) : null);
    // A connection's session takes the model chosen from that connection, not the role's.
    const defaults = target
      ? { model: target.model, effort: null }
      : connection
        ? { model: connection.model, effort: null }
        : placeholderRoute
          ? { model: null, effort: null }
          : roleStartDefaults(this.deps, req.role, provider, this.provider(provider), project);
    const autonomy = req.autonomy ?? project?.autonomy ?? settings.autonomy.default;
    if (!placeholderRoute) {
      // A `docker` project's sessions run in containers, which no provider credentials reach yet.
      this.deps.sandboxes?.assertStartable(req.role, project, this.provider(provider));
      this.assertReadOnlySupported(req.role, provider, autonomy);
      // Either value is refused where plan mode doesn't exist, as for PATCH.
      if (req.planMode !== undefined) this.assertPlanModeSupported(req.role, provider);
    }
    return {
      id: randomUUID(),
      projectId: req.projectId,
      role: req.role,
      parentSessionId: req.parentSessionId ?? null,
      startedBy: req.startedBy,
      purpose: work.purpose,
      workKey: work.workKey,
      scope: work.scope,
      progress: null,
      title: req.title ?? null,
      provider,
      ...(connection ? { connectionId: connection.connectionId } : {}),
      model: target ? target.model : (req.model ?? defaults.model),
      // A routed start takes the CLI's own effort: one asked for may mean nothing on the CLI chosen.
      effort: target ? null : (req.effort ?? defaults.effort),
      autonomy,
      planMode: req.planMode ?? false,
      // Frozen now, from the project's own folder (§9 Project checks).
      checks: freezeChecks(project?.path, req.role, {
        untilPass: req.untilChecksPass,
        maxRounds: req.checkRounds,
      }),
      status: work.queued ? "queued" : "starting",
      cwd: project?.path ?? ".",
      worktreePath: null,
      branch: null,
      baseBranch: null,
      issue: req.issue ?? null,
      pr: null,
      resumeToken: null,
      runnerId: null,
      automationRunId: null,
      rootThreadId: null,
      createdAt: now,
      updatedAt: now,
      endedAt: null,
    };
  }

  /** List all connection and sign-in model choices evaluated against project policy. */
  projectModelChoices(projectId: string, start?: Session): PmModelChoicesResponse {
    const project = this.deps.projects.get(projectId);
    return {
      projectId: project.id,
      choices: listProjectModelChoices(this.pmChoiceDeps(project, start), project),
    };
  }

  /**
   * Pure dry-run simulation of which connection, model, tool-kind enforcement, and budgets would
   * apply if a session started right now. Makes zero DB writes, runner calls, or model calls.
   */
  simulateStartTarget(req: {
    projectId: string;
    role: "agent" | "pm";
    provider?: string | null;
    connectionId?: string | null;
    model?: string | null;
    autonomy?: AutonomyLevel;
  }): {
    connection: { source: string; id: string | null; name: string } | null;
    model: {
      provider: string;
      model: string | null;
      allowedByPolicy: boolean;
      available: boolean;
      fallbackUsed: boolean;
      reason: string | null;
    };
    holds: BudgetHold[];
    toolKindRulesCount: number;
    toolKindsEnforced: boolean;
    warnings: string[];
  } {
    const project = this.deps.projects.get(req.projectId);
    const warnings: string[] = [];
    const rulesCount = this.deps.toolKinds?.rules().length ?? 0;

    if (req.role === "agent") {
      const deps = this.pmChoiceDeps(project, { role: "agent", autonomy: req.autonomy });
      const resolution = resolvePmModelSelection(deps, project, {
        connectionId: req.connectionId ?? null,
        provider: req.provider ?? null,
        model: req.model ?? null,
      });
      if (resolution.kind === "selected") {
        const t = resolution.target;
        const conn = t.connectionId ? this.deps.connections?.get(t.connectionId) : undefined;
        const source = t.connectionId ? `connection:${t.connectionId}` : `sign-in:${t.provider}`;
        const label = conn?.name ?? `${t.provider} sign-in`;
        const holds = this.budgetHolds({
          projectId: project.id,
          role: "agent",
          connection: source,
          sessionId: null,
        });
        const info = this.provider(t.provider);
        const toolKindsEnforced = rulesCount === 0 || Boolean(info?.capabilities.toolKinds);
        if (!toolKindsEnforced) {
          warnings.push(`${t.provider} cannot enforce declared tool kinds.`);
        }
        if (resolution.fallbackFrom) {
          warnings.push(
            `Requested ${resolution.fallbackFrom.label} unavailable (${resolution.fallbackFrom.detail}); fell back to ${label}.`,
          );
        }
        return {
          connection: { source, id: t.connectionId, name: label },
          model: {
            provider: t.provider,
            model: t.model,
            allowedByPolicy: true,
            available: holds.length === 0,
            fallbackUsed: Boolean(resolution.fallbackFrom),
            reason: holds[0]?.reason ?? null,
          },
          holds,
          toolKindRulesCount: rulesCount,
          toolKindsEnforced,
          warnings,
        };
      }
      return {
        connection: null,
        model: {
          provider: req.provider ?? "auto",
          model: req.model ?? null,
          allowedByPolicy: false,
          available: false,
          fallbackUsed: false,
          reason: resolution.reason,
        },
        holds: resolution.heldBy,
        toolKindRulesCount: rulesCount,
        toolKindsEnforced: rulesCount === 0,
        warnings: [resolution.reason],
      };
    }

    // PM role simulation
    let routed: Routed | null = null;
    let holds: BudgetHold[] = [];
    let routeError: string | null = null;
    try {
      routed = this.routeStart(
        { role: "pm", provider: (req.provider ?? undefined) as StartSessionRequest["provider"] },
        project,
      );
    } catch (error) {
      if (error instanceof RouteBudgetHeldError) {
        holds = error.holds;
        routeError = error.message;
      } else {
        routeError = errorMessage(error);
      }
    }
    const targetProvider =
      routed?.target.provider ??
      this.configuredProvider("pm", projectDefaultProvider(project)) ??
      autoOrder(this.deps.runner.providers().map((p) => p.id))[0] ??
      "claude";
    const targetConnId = routed?.target.connectionId ?? null;
    const targetModel = routed?.target.model ?? this.deps.settings.get().providers.pm.model ?? null;
    const source = targetConnId ? `connection:${targetConnId}` : `sign-in:${targetProvider}`;
    const conn = targetConnId ? this.deps.connections?.get(targetConnId) : undefined;
    const label = conn?.name ?? `${targetProvider} sign-in`;
    if (holds.length === 0) {
      holds = this.budgetHolds({
        projectId: project.id,
        role: "pm",
        connection: source,
        sessionId: null,
      });
    }
    const refusal =
      this.deps.models?.refusal?.(
        { provider: targetProvider, model: targetModel, connectionId: targetConnId },
        "code-agent",
      ) ?? null;
    const info = this.provider(targetProvider);
    const toolKindsEnforced = rulesCount === 0 || Boolean(info?.capabilities.toolKinds);
    if (!toolKindsEnforced) {
      warnings.push(`${targetProvider} cannot enforce declared tool kinds.`);
    }
    if (refusal) warnings.push(refusal);
    if (routeError) warnings.push(routeError);
    return {
      connection: { source, id: targetConnId, name: label },
      model: {
        provider: targetProvider,
        model: targetModel,
        allowedByPolicy: !refusal && !routeError,
        available: !routeError && !refusal && holds.length === 0,
        fallbackUsed: Boolean(routed?.route.skipped.length),
        reason: routeError ?? refusal ?? holds[0]?.reason ?? null,
      },
      holds,
      toolKindRulesCount: rulesCount,
      toolKindsEnforced,
      warnings,
    };
  }

  /** Queued starts that wait for a model or connection that can run them, oldest first. */
  waitingForModel(): Session[] {
    return this.deps.repo
      .queuedWithMeta()
      .filter(
        ({ session, meta }) => session.status === "queued" && Boolean(meta?.pending?.waitingModel),
      )
      .sort(
        (a, b) =>
          (a.meta?.pending?.orderKey ?? Date.parse(a.session.createdAt)) -
          (b.meta?.pending?.orderKey ?? Date.parse(b.session.createdAt)),
      )
      .map(({ session }) => session);
  }

  private pmChoiceDeps(
    project: ReturnType<ProjectService["get"]> | null,
    req?: Pick<StartSessionRequest, "role" | "autonomy" | "planMode">,
  ): PmModelChoiceDeps {
    const role = req?.role ?? "agent";
    const settings = this.deps.settings.get();
    const autonomy = req?.autonomy ?? project?.autonomy ?? settings.autonomy.default;
    return {
      connections: () => this.deps.connections?.list?.() ?? [],
      providers: () => this.deps.runner.providers(),
      connected: () => this.deps.runner.isConnected(),
      roleDefault: settings.providers[role],
      routing:
        this.deps.routing &&
        "evaluateChoice" in this.deps.routing &&
        this.deps.routing.evaluateChoice
          ? (this.deps.routing as RoutingService)
          : undefined,
      models: this.deps.models?.refusal ? (this.deps.models as ModelService) : undefined,
      budgetHolds: (source) =>
        this.budgetHolds({
          projectId: project?.id ?? null,
          role,
          connection: source,
          sessionId: null,
        }),
      eligible: (t) => {
        const info = this.provider(t.provider);
        if (
          (this.deps.toolKinds?.rules().length ?? 0) > 0 &&
          info &&
          !info.capabilities.toolKinds
        ) {
          return "It can't make the MCP tools you declared kinds for ask you first";
        }
        try {
          this.deps.sandboxes?.assertStartable(role, project, info);
          this.assertReadOnlySupported(role, t.provider, autonomy);
          if (req?.planMode) this.assertPlanModeSupported(role, t.provider);
          if (
            t.connectionId &&
            this.deps.runner.isConnected() &&
            this.deps.runner.apiConnections?.() !== true
          ) {
            return "The runner is too old to run a session on an API-key connection";
          }
          return null;
        } catch (error) {
          return errorMessage(error);
        }
      },
    };
  }

  private reResolveWaitingModel(
    session: Session,
    meta: StoredStartMeta,
    pending: PendingStart,
  ): "ok" | "waiting" {
    const waiting = pending.waitingModel;
    if (!waiting) return "ok";
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    const resolution = resolvePmModelSelection(
      this.pmChoiceDeps(project, {
        role: session.role,
        autonomy: session.autonomy,
        planMode: session.planMode,
      }),
      project,
      {
        connectionId: waiting.requestedConnectionId ?? null,
        provider: waiting.requestedProvider ?? null,
        model: waiting.requestedModel ?? null,
      },
    );
    if (resolution.kind === "queued") {
      const sameReason = waiting.reason === resolution.reason;
      const sameHolds =
        (pending.heldBy?.length ?? 0) === resolution.heldBy.length &&
        (pending.heldBy ?? []).every((h, i) => h.budgetId === resolution.heldBy[i]?.budgetId);
      if (!sameReason || !sameHolds) {
        this.deps.repo.setStartMeta(session.id, (m) => {
          const base = m ?? meta;
          const prev = base.pending ?? pending;
          return {
            ...base,
            pending: {
              ...prev,
              waitingModel: {
                ...waiting,
                reason: resolution.reason,
                blockerKey: resolution.blockerKey,
              },
              ...(resolution.heldBy.length ? { heldBy: resolution.heldBy } : { heldBy: undefined }),
            },
          };
        });
        this.notifyHeldChanged();
      }
      return "waiting";
    }
    this.deps.repo.update(session.id, (s) => ({
      ...s,
      provider: resolution.target.provider,
      connectionId: resolution.target.connectionId ?? null,
      model: resolution.target.model,
      effort: null,
    }));
    if (resolution.route) {
      this.deps.repo.setStartMeta(session.id, (m) => ({
        ...(m ?? meta),
        routing: resolution.route ?? undefined,
      }));
    }
    return "ok";
  }

  private routableSpec(req: StartSessionRequest): RoutableStart | undefined {
    if (req.connectionId || req.model !== undefined) return undefined;
    if (req.provider && req.provider !== "auto") return undefined;
    return {
      role: req.role,
      ...(req.provider ? { provider: req.provider } : {}),
      ...(req.autonomy ? { autonomy: req.autonomy } : {}),
      ...(req.planMode !== undefined ? { planMode: req.planMode } : {}),
    };
  }

  private reRoutePendingStart(
    session: Session,
    meta: StoredStartMeta,
    pending: PendingStart,
  ): "ok" | "held" | "failed" {
    const routable = pending.routable;
    if (!routable) return "ok";
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    let routed: Routed | null = null;
    try {
      routed = this.routeStart(
        {
          role: routable.role,
          provider: routable.provider,
          autonomy: routable.autonomy,
          planMode: routable.planMode,
        },
        project,
      );
    } catch (error) {
      if (error instanceof RouteBudgetHeldError) {
        this.updatePendingHold(session.id, meta, pending, error.holds);
        return "held";
      }
      this.clearPendingOnFailure(session.id, meta);
      this.deps.launcher.fail(session.id, "start", error);
      return "failed";
    }
    try {
      const target = routed?.target ?? null;
      const provider =
        target?.provider ??
        this.resolveProvider(
          {
            role: routable.role,
            provider: routable.provider,
            startedBy: session.startedBy,
            workspace: pending.workspace,
          } as StartSessionRequest,
          project ? projectDefaultProvider(project) : null,
        );
      const connectionId = target?.connectionId ?? null;
      const defaults = target
        ? { model: target.model, effort: null }
        : roleStartDefaults(this.deps, routable.role, provider, this.provider(provider), project);
      const { model, effort } = defaults;
      this.deps.sandboxes?.assertStartable(routable.role, project, this.provider(provider));
      this.assertReadOnlySupported(routable.role, provider, session.autonomy);
      if (session.planMode) this.assertPlanModeSupported(routable.role, provider);
      this.assertModelAllowed({ provider, model, connectionId });
      this.deps.repo.update(session.id, (s) => ({
        ...s,
        provider,
        connectionId,
        model,
        effort,
      }));
      if (routed) {
        this.deps.repo.setStartMeta(session.id, (m) => ({
          ...(m ?? meta),
          routing: routed.route,
        }));
      }
      return "ok";
    } catch (error) {
      this.clearPendingOnFailure(session.id, meta);
      this.deps.launcher.fail(session.id, "start", error);
      return "failed";
    }
  }

  private updatePendingHold(
    sessionId: string,
    meta: StoredStartMeta,
    pending: PendingStart | null | undefined,
    holds: BudgetHold[],
  ): void {
    const orderKey = pending?.orderKey ?? this.nextOrder();
    this.deps.repo.setStartMeta(sessionId, (m) => {
      const base = m ?? meta;
      const prev = base.pending ?? pending;
      return {
        ...base,
        queuedBehind: [],
        pending: {
          workspace: prev?.workspace ?? { mode: base.workspaceMode },
          ...(prev?.input ? { input: prev.input } : {}),
          ...(prev?.fork ? { fork: prev.fork } : {}),
          ...(prev?.forkRequest ? { forkRequest: prev.forkRequest } : {}),
          ...(prev?.operationId ? { operationId: prev.operationId } : {}),
          ...(prev?.routable ? { routable: prev.routable } : {}),
          ...(prev?.factoryOwned ? { factoryOwned: prev.factoryOwned } : {}),
          ...(prev?.roleOwned ? { roleOwned: prev.roleOwned } : {}),
          ...(prev?.automationOwned ? { automationOwned: prev.automationOwned } : {}),
          ...(prev?.triageItemId ? { triageItemId: prev.triageItemId } : {}),
          ...(orderKey !== undefined ? { orderKey } : {}),
          heldBy: holds,
        },
      };
    });
    this.notifyHeldChanged();
  }

  private clearPendingOnFailure(sessionId: string, meta: StoredStartMeta): void {
    const hadHeld = Boolean(meta.pending?.heldBy?.length);
    this.deps.repo.setStartMeta(sessionId, (m) => ({
      ...(m ?? meta),
      queuedBehind: [],
      pending: null,
    }));
    if (hadHeld) this.notifyHeldChanged();
  }

  private async deliverQueuedCompaction(session: Session, next: QueuedMessage): Promise<boolean> {
    const refusal = compactRefusal(session, this.provider(session.provider, session.id), {
      delivering: this.delivering.has(session.id),
      queued: 0,
      checking: this.checkRuns?.isRunning(session.id) ?? false,
    });
    if (refusal) return false;
    this.assertModelAllowed({ ...session, model: hostedModel(this.deps.repo, session) });
    this.delivering.add(session.id);
    try {
      await startCompaction(
        {
          repo: this.deps.repo,
          launcher: this.deps.launcher,
          runnerOf: (s) => this.runnerOf(s),
          toolKinds: this.deps.toolKinds,
          budgetGate: this.budgetGateFn,
          outbox: this.deps.outbox,
          operationId: next.id,
          messageId: next.id,
          stillExists: () => Boolean(this.deps.outbox.get(session.id, next.id)),
        },
        session,
      );
      return true;
    } finally {
      this.delivering.delete(session.id);
    }
  }

  private nextOrder(): number | undefined {
    return this.deps.order?.next();
  }

  private notifyHeldChanged(): void {
    this.heldChangedFn?.();
  }

  private notifyReleaseDue(sessionId?: string): void {
    this.releaseDueFn?.(sessionId);
  }

  private missing(id: string): never {
    throw new ServiceError(404, "session_not_found", `No session ${id}`);
  }
}
