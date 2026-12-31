import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type BudgetHold,
  type BudgetTarget,
  type McpServerConfig,
  type Project,
  type Session,
  SessionOptions,
  tokenSaverLevel,
  type UserInput,
  type WorkspaceRequest,
} from "@agent-rishi/contracts";
import { agentRishiSystemPrompt, MCP_SERVER_NAME } from "../../mcp/prompt";
import { errorMessage, ServiceError } from "../errors";
import { hasOwnToolsOnly } from "../factory/starter";
import { runnerTargetKey } from "../models/newest-model";
import { agentSandbox } from "../projects/agent-sandbox";
import {
  clonesWorkspaces,
  isRemoteRunner,
  type RunnerPort,
  runnerErrorCode,
  runnerForSession,
  runnerUnavailable,
} from "../runner-port";
import {
  BudgetHoldError,
  OperationWithdrawnError,
  sessionBudgetTarget,
  UncertainOperationError,
} from "./claims";
import { type PreparedWorkspace, prepareCloneWorkspace, restoreClone } from "./clone-workspace";
import { slugWords } from "./conflicts";
import type { ForkStart } from "./fork";
import { withHandoffBrief } from "./handoff";
import type { LauncherDeps, LaunchFork, LaunchOptions, ResumedDelivery } from "./launch-options";
import {
  defaultWorkspaceMeta as defaultMeta,
  pinnedWorkspace,
  plainWorkspace as plain,
  type SpendReservationPort,
} from "./launcher-helpers";
import { isTransientRunnerError } from "./outbox-holds";
import { ownBranch } from "./own-branch";
import { assertPermissionsSupported } from "./permissions";
import { clearDispatched, reconcileOperation, recordDispatched } from "./reconcile";
import { clearHostedModel } from "./reconfigure";
import { restoreFrom } from "./recorded-checkpoint";
import { withSetupNote } from "./setup-failure";
import { restoredSetup, seenSetups, settleSetup } from "./setup-gate";
import { cliThere, type TargetCliDeps } from "./target-cli";
import { tokenSaverNote } from "./token-saver";
import { setUnanswered, unansweredCode } from "./unanswered-start";

const PREPARE_TIMEOUT_MS = 10 * 60_000;
const START_TIMEOUT_MS = 60_000;
/**
 * `session.start` refusals after which no provider process of the session runs on the runner:
 * it was neither hosted nor being opened (those answer `session_exists`), and this open failed.
 */
const NOTHING_RUNS = new Set(["open_failed", "unknown_provider"]);

/**
 * Starts sessions on their runner (the one in `sessions.runnerId`, else the home runner):
 * prepares the workspace (`workspace.prepare`), then opens the provider session
 * (`session.start`). Failures mark the session failed and raise a `run_failed` inbox item
 * instead of throwing, since starts run in the background.
 */
export class SessionLauncher {
  /** What an agent may move to when its CLI can't run on its project's target (`cliThere`). */
  agentChoices: TargetCliDeps["agentChoices"];
  private budgetGateFn: ((target: BudgetTarget) => BudgetHold[]) | undefined;
  private heldChangedFn: (() => void) | undefined;
  private reservations: SpendReservationPort | undefined;
  private repoDamagedFn:
    | ((projectId: string, runner: RunnerPort) => Promise<string | null> | string | null)
    | undefined;

  constructor(private readonly deps: LauncherDeps) {
    this.budgetGateFn = deps.budgetGate;
    this.heldChangedFn = deps.onHeldChanged;
    this.reservations = deps.spendReservations;
  }

  /** Refuse new worktrees in projects whose repository failed startup health checks. */
  setRepoDamagedCheck(
    check: (projectId: string, runner: RunnerPort) => Promise<string | null> | string | null,
  ): void {
    this.repoDamagedFn = check;
  }

  /** Wire the budget gate and held-work notifier once `UsageService` is built (§8, F10b). */
  setBudgetGate(
    gate: (target: BudgetTarget) => BudgetHold[],
    onHeldChanged?: () => void,
    reservations?: SpendReservationPort,
  ): void {
    this.budgetGateFn = gate;
    this.heldChangedFn = onHeldChanged;
    this.reservations = reservations;
  }

  private checkBudget(session: Session): void {
    if (!this.budgetGateFn) return;
    const holds = this.budgetGateFn(sessionBudgetTarget(session));
    if (holds.length > 0) throw new BudgetHoldError(holds);
  }

  /**
   * Start a new session in the background: failures mark it failed (see `start`). A start the
   * runner didn't answer is recorded as such (`unanswered-start.ts`): the session may still open.
   * A budget hold keeps the start queued with its pending record rather than failing it.
   */
  async launch(sessionId: string, opts: LaunchOptions): Promise<void> {
    const opId =
      opts.operationId ??
      this.deps.repo.find(sessionId)?.startMeta?.pending?.operationId ??
      randomUUID();
    const withOp: LaunchOptions = { ...opts, operationId: opId };
    try {
      await this.start(sessionId, withOp);
    } catch (error) {
      if (error instanceof OperationWithdrawnError || error instanceof UncertainOperationError)
        return;
      if (error instanceof BudgetHoldError) {
        this.holdStart(sessionId, withOp, error.holds);
        return;
      }
      const code = unansweredCode(error);
      if (code) setUnanswered(this.deps.repo, sessionId, { code, at: new Date().toISOString() });
      this.fail(sessionId, "start", error);
    }
  }

  /** Keep a launch that hit a budget hold queued with its pending record (§8, F10b). */
  private holdStart(sessionId: string, opts: LaunchOptions, holds: BudgetHold[]): void {
    const found = this.deps.repo.find(sessionId);
    if (!found || found.session.status === "stopped" || found.session.status === "completed") {
      return;
    }
    const prevPending = found.startMeta?.pending;
    const orderKey = prevPending?.orderKey ?? opts.orderKey ?? this.deps.order?.next();
    const routable = prevPending?.routable ?? opts.routable;
    this.deps.repo.setStartMeta(sessionId, (m) => ({
      ...(m ?? defaultMeta(opts.workspace)),
      pending: {
        workspace: opts.workspace,
        ...(opts.storedInput
          ? { input: opts.storedInput }
          : prevPending?.input
            ? { input: prevPending.input }
            : {}),
        ...(opts.fork ? { fork: opts.fork } : {}),
        ...(orderKey !== undefined ? { orderKey } : {}),
        ...(opts.operationId ? { operationId: opts.operationId } : {}),
        ...(routable ? { routable } : {}),
        ...(opts.factoryOwned ? { factoryOwned: opts.factoryOwned } : {}),
        ...(opts.roleOwned ? { roleOwned: opts.roleOwned } : {}),
        ...(opts.automationOwned ? { automationOwned: opts.automationOwned } : {}),
        ...(opts.triageItemId ? { triageItemId: opts.triageItemId } : {}),
        ...(prevPending?.conflictWait ? { conflictWait: true } : {}),
        heldBy: holds,
      },
    }));
    this.deps.repo.update(sessionId, (s) =>
      s.status === "stopped" || s.status === "completed" ? s : { ...s, status: "queued" },
    );
    this.heldChangedFn?.();
  }

  /**
   * A connection session's first start: the tool-call check of its model (§4.2), when the model
   * has none yet. It runs beside the start and never holds it up or fails it: a model that
   * doesn't pass still runs, and its picker warns (the owner's choice).
   */
  private checkToolUse(sessionId: string): void {
    const session = this.deps.repo.find(sessionId)?.session;
    const ensure = this.deps.connections?.ensureToolCheck?.bind(this.deps.connections);
    if (
      !session?.connectionId ||
      !session.model ||
      !ensure ||
      (session.team && session.team.teamId !== "planning")
    )
      return;
    // No call to a model the profile refuses, not even a check (§5); the start fails on it.
    try {
      this.deps.models?.assertAllowed({
        provider: session.provider,
        model: session.model,
        connectionId: session.connectionId,
      });
    } catch {
      return;
    }
    void ensure(session.connectionId, session.model, {
      id: session.id,
      role: session.role,
      projectId: session.projectId,
    });
  }

  /**
   * Start a session: in a project whose sessions run in containers, it gets its own first
   * (`docs/remote-runners.md` §8). A start that fails after that removes the container again
   * and forgets it, so the next message starts over in a new one rather than anywhere else.
   */
  private async start(sessionId: string, opts: LaunchOptions): Promise<void> {
    this.keepWorkspaceStart(sessionId, opts);
    const session = this.deps.repo.get(sessionId);
    if (session.status === "stopped" || session.status === "completed") {
      throw new OperationWithdrawnError();
    }
    this.checkBudget(session);
    this.checkToolUse(sessionId);
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    const sandboxes = this.deps.sandboxes;
    if (!project || !sandboxes?.wants(session, project, { fork: opts.fork !== undefined })) {
      return this.startOn(session, project, opts);
    }
    const home = this.deps.runner.providers().find((p) => p.id === session.provider);
    const runnerId = await sandboxes.place(session, project, home);
    const placed = this.deps.repo.update(sessionId, (s) => ({ ...s, runnerId }));
    try {
      await this.startOn(placed, project, opts);
    } catch (error) {
      await sandboxes.release(this.deps.repo.get(sessionId), { force: true }).catch(() => null);
      // The folder and branch were that runner's: on this computer they would name something else.
      const { cwd, worktreePath, branch, baseBranch, resumeToken } = session;
      this.deps.repo.update(sessionId, (s) => ({
        ...s,
        ...{ runnerId: null, cwd, worktreePath, branch, baseBranch, resumeToken },
      }));
      throw error;
    }
  }

  /**
   * Prepare the session's workspace on its runner, record it on the session, then open the
   * provider session. Throws on failure; nothing reaches the provider when the workspace could
   * not be prepared.
   */
  private async startOn(asked: Session, project: Project | null, opts: LaunchOptions) {
    const { repo } = this.deps;
    const sessionId = asked.id;
    const runner = runnerForSession(this.deps, sessionId);
    await this.requireRunner(runner);
    const session = await cliThere(
      { ...this.deps, agentChoices: this.agentChoices },
      runner,
      asked,
      project,
    );
    const ws = await this.prepareWorkspace(runner, session, project, opts.workspace, opts.fork);
    if (
      session.team?.permissions?.rights.includes("write-code") &&
      (!ws.worktreePath || ws.cwd === project?.path)
    ) {
      throw new ServiceError(
        409,
        "team_worktree_required",
        "The role requires its own Git worktree",
      );
    }
    repo.update(sessionId, (s) => ({
      ...s,
      cwd: ws.cwd,
      worktreePath: ws.worktreePath,
      branch: ws.branch,
      baseBranch: ws.baseBranch,
    }));
    // Prepared: later starts open the session where it now is.
    repo.setStartMeta(sessionId, (m) => ({
      ...defaultMeta(opts.workspace),
      ...m,
      workspaceStart: null,
      ...(ws.fallback ? { workspaceFallback: ws.fallback } : {}),
    }));
    const brief = this.pendingBrief(sessionId);
    const input = brief ? withHandoffBrief(brief, opts.input) : opts.input;
    const result = await this.open(
      runner,
      {
        ...session,
        cwd: ws.cwd,
        worktreePath: ws.worktreePath,
        branch: ws.branch,
        baseBranch: ws.baseBranch,
      },
      withSetupNote(input, ws.setupNote),
      opts.operationId,
      opts.beforeDispatch,
      opts.resumedDelivery,
    );
    if (brief) this.briefDelivered(sessionId);
    repo.update(sessionId, (s) => ({
      ...s,
      resumeToken: s.resumeToken ?? result.resumeToken,
      runnerId: runner.runnerId() ?? s.runnerId,
      status: s.status === "starting" ? (input ? "running" : "idle") : s.status,
    }));
  }

  /**
   * Re-open a session the runner no longer hosts (runner restart, stopped session) through the
   * provider's resume token, optionally starting a turn. Throws on failure. A session whose
   * workspace was never prepared (its first start failed) gets it prepared now, as at its first
   * start: a fork its worktree, any other session the workspace it asked for. It never runs in
   * the project folder in its place. A handoff whose brief no start delivered yet (§9) sends it
   * now, ahead of `input`.
   */
  async resume(
    session: Session,
    input?: UserInput,
    operationId?: string,
    beforeDispatch?: () => void,
    resumedDelivery?: ResumedDelivery,
  ): Promise<void> {
    const opId = operationId ?? input?.deliveryId ?? randomUUID();
    const unprepared = this.pendingForkStart(session) ?? this.pendingWorkspaceStart(session);
    if (unprepared) {
      await this.start(session.id, {
        ...unprepared,
        ...(input ? { input } : {}),
        operationId: opId,
        beforeDispatch,
        resumedDelivery,
      });
      return;
    }
    // A container session whose start failed has none: it gets one now, never runs elsewhere.
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    if (project && this.deps.sandboxes?.wants(session, project)) {
      await this.start(session.id, {
        workspace: { mode: "worktree", ...pinnedWorkspace(session) },
        ...(input ? { input } : {}),
        operationId: opId,
        beforeDispatch,
        resumedDelivery,
      });
      return;
    }
    const runner = runnerForSession(this.deps, session.id);
    await this.requireRunner(runner);
    const { session: current, setupNote } = await this.restoreWorktree(session);
    const brief = this.pendingBrief(session.id);
    const first = brief ? withHandoffBrief(brief, input) : input;
    const result = await this.open(
      runner,
      current,
      withSetupNote(first, setupNote),
      opId,
      beforeDispatch,
      resumedDelivery,
    );
    if (brief) this.briefDelivered(session.id);
    this.deps.repo.update(session.id, (s) => ({
      ...s,
      resumeToken: result.resumeToken ?? s.resumeToken,
      runnerId: runner.runnerId() ?? s.runnerId,
    }));
  }

  /**
   * Recreate a worktree that cleanup removed (§9), at the same path from the session's branch,
   * running the project's setup again. A no-op for sessions that still have their worktree.
   */
  async restoreWorktree(session: Session): Promise<{ session: Session; setupNote: string | null }> {
    if (!session.worktreeRemovedAt || !session.projectId) return { session, setupNote: null };
    const project = this.deps.projects.get(session.projectId);
    const runner = runnerForSession(this.deps, session.id);
    if (clonesWorkspaces(runner)) {
      return restoreClone({ ...this.deps, gate: this.gate(runner) }, runner, session, project);
    }
    const result = await runner.request(
      {
        name: "workspace.prepare",
        sessionId: session.id,
        repoPath: project.path,
        strategy: "worktree",
        path: session.worktreePath ?? undefined,
        branch: session.branch ?? undefined,
        baseRef: session.baseBranch ?? project.defaultBranch ?? undefined,
        ...pinnedWorkspace(session),
        ...restoredSetup(this.deps.inbox, session, project),
        ...agentSandbox(this.deps.projects, project, runner),
      },
      PREPARE_TIMEOUT_MS,
    );
    this.deps.log?.(`session ${session.id}: recreated worktree ${result.cwd}`);
    const updated = this.deps.repo.update(session.id, (s) => ({
      ...s,
      cwd: result.cwd,
      worktreePath: result.cwd,
      branch: result.branch ?? s.branch,
      worktreeRemovedAt: null,
    }));
    return {
      session: updated,
      setupNote: await settleSetup(this.gate(runner), updated, project, result),
    };
  }

  /** What settles setup the runner held (`setup-gate.ts`). */
  private gate(runner: RunnerPort) {
    const sandbox = (project: Project) => agentSandbox(this.deps.projects, project, runner);
    return { inbox: this.deps.inbox, runner, timeoutMs: PREPARE_TIMEOUT_MS, sandbox };
  }

  private acknowledgeResumedDelivery(sessionId: string, delivery?: ResumedDelivery): void {
    const message = delivery && this.deps.outbox?.get(sessionId, delivery.messageId);
    if (message) this.deps.outbox?.remove(message, "sent");
  }

  /**
   * Mark a session failed with an inbox item explaining why. A provider that refused to open it
   * (`open_failed`) was reported by the runner first, as the process crash that raised the item
   * (or updated the session's open one), so no second item is raised for the same failure.
   */
  fail(sessionId: string, key: string, error: unknown): void {
    const message = errorMessage(error);
    this.deps.log?.(`session ${sessionId}: ${message}`);
    const found = this.deps.repo.find(sessionId);
    if (!found) return;
    const session = this.deps.repo.update(sessionId, (s) =>
      s.status === "stopped" ? s : { ...s, status: "failed" },
    );
    if (runnerErrorCode(error) === "open_failed") return;
    this.deps.inbox.raiseRunFailed(session, key, message);
  }

  /**
   * Open the provider session on the runner (`session.start`) with a freshly minted MCP token,
   * then retire the tokens no running process holds (§8.3). Started: the session's other
   * tokens (their processes are gone). Refused because the session already runs or is being
   * opened (`session_exists`, a second resume racing the first after a restart): only the new
   * token, since that process holds an earlier one. Could not be opened: all of them, nothing
   * runs. Any other failure (a timeout, a lost connection, an error once the process ran)
   * retires nothing: a process may hold the new token or an earlier one; the next open or the
   * session's end retires them.
   *
   * A start the runner answered too late, though a turn of the session already started meanwhile
   * (its events came first), did open it: it counts as opened, with the resume token its events
   * carry, rather than failing a session that is working.
   */
  private async open(
    runner: RunnerPort,
    given: Session,
    input: UserInput | undefined,
    operationId: string = randomUUID(),
    beforeDispatch?: (session: Session) => void,
    resumedDelivery?: ResumedDelivery,
  ) {
    // On the model as it is now (a change may have landed while the workspace was prepared),
    // and the same one is what the runner is asked to open.
    const stored = this.deps.repo.find(given.id)?.session ?? given;
    if (stored.status === "stopped" || stored.status === "completed") {
      throw new OperationWithdrawnError();
    }
    let session: Session = {
      ...given,
      model: stored.model,
      effort: stored.effort,
      connectionId: stored.connectionId,
      autonomy: stored.autonomy,
      planMode: stored.planMode,
    };
    const meta = this.deps.repo.find(given.id)?.startMeta;
    const targetKey = runnerTargetKey(runner);
    const turnsBefore = this.deps.repo.turnCount(session.id);
    const firstStart = !session.resumeToken && turnsBefore === 0;
    if (firstStart && meta?.followNewest && this.deps.newestModel && !session.connectionId) {
      const targetModels = runner.providers().find((p) => p.id === session.provider)?.models ?? [];
      const guarded = this.deps.newestModel.guardLaunchModel({
        role: session.role,
        provider: session.provider,
        models: targetModels,
        targetKey,
        currentModel: session.model,
      });
      if (guarded !== session.model) {
        session = { ...session, model: guarded };
        this.deps.repo.update(session.id, (s) => ({ ...s, model: guarded }));
      }
    }
    assertPermissionsSupported(runner, session);
    const permission = session.team?.permissions;
    if (
      permission &&
      (permission.vaultItemIds.length ||
        permission.rights.some((right) => right !== "read-repository")) &&
      this.deps.teamPermissionActive?.(session) !== true
    ) {
      throw new ServiceError(
        403,
        "team_permissions_inactive",
        "This team step is no longer approved for dispatch",
      );
    }
    this.checkBudget(session);
    this.deps.models?.assertAllowed({
      provider: session.provider,
      model: session.model,
      connectionId: session.connectionId,
    });
    if (session.team?.capability && session.team.capability !== "code-agent") {
      this.deps.models?.assertAllowed(
        {
          provider: session.provider,
          model: session.model,
          connectionId: session.connectionId,
        },
        session.team.capability,
      );
    }
    const token = runner.mcpProxyUrl()
      ? this.deps.tokens.mint({
          role: session.role,
          sessionId: session.id,
          projectId: session.projectId,
        })
      : null;
    this.markVendorHistory(runner, session);
    try {
      const options = this.sessionOptions(session, token);
      const start = (toolKindsDigest: string | undefined) => {
        const latest = this.deps.repo.find(session.id)?.session ?? session;
        if (latest.status === "stopped" || latest.status === "completed") {
          throw new OperationWithdrawnError();
        }
        this.checkBudget({ ...session, model: latest.model, connectionId: latest.connectionId });
        this.reservations?.reserveSpend(
          operationId,
          sessionBudgetTarget({
            ...session,
            model: latest.model,
            connectionId: latest.connectionId,
          }),
        );
        beforeDispatch?.(latest);
        recordDispatched(this.deps.repo, session.id, {
          operationId,
          kind: "start",
          runnerInstanceId: runner.instanceId?.() ?? null,
          dispatchedAt: new Date().toISOString(),
          turnsBefore,
          hasInput: Boolean(input),
          hadResumeToken: Boolean(session.resumeToken),
          ...resumedDelivery,
        });
        return runner.request(
          {
            name: "session.start",
            operationId,
            sessionId: session.id,
            providerId: session.provider,
            // Lowered while it waited for the runner: the session opens at that level.
            options: {
              ...options,
              autonomy: latest.autonomy,
              planMode: latest.planMode ?? false,
            },
            input,
            ...(toolKindsDigest ? { toolKindsDigest } : {}),
          },
          START_TIMEOUT_MS,
        );
      };
      const result = this.deps.toolKinds
        ? await this.deps.toolKinds.run(runner, start)
        : await start(undefined);
      this.acknowledgeResumedDelivery(session.id, resumedDelivery);
      clearDispatched(this.deps.repo, session.id, operationId);
      if (this.endedMeanwhile(session.id)) {
        const stop = { name: "session.stop", sessionId: session.id } as const;
        await runner.request(stop, 15_000).catch(() => undefined);
        throw new OperationWithdrawnError();
      }
      if (token) this.deps.tokens.revokeSession(session.id, token);
      setUnanswered(this.deps.repo, session.id, null);
      // Opened on the session's model: no older one is still running.
      clearHostedModel(this.deps.repo, session.id);
      if (
        firstStart &&
        meta?.followNewest &&
        this.deps.newestModel &&
        !session.connectionId &&
        session.model
      ) {
        this.deps.newestModel.recordWorkingModel(
          session.role,
          session.provider,
          targetKey,
          session.model,
        );
      }
      return result;
    } catch (failure) {
      const code = runnerErrorCode(failure);
      const error = code === "session_stopped" ? new OperationWithdrawnError() : failure;
      if (error instanceof BudgetHoldError || error instanceof OperationWithdrawnError) {
        this.reservations?.releaseSpend(operationId);
        clearDispatched(this.deps.repo, session.id, operationId);
        if (token) this.deps.tokens.revoke(token);
        throw error;
      }
      if (token && code === "session_exists") this.deps.tokens.revoke(token);
      if (token && NOTHING_RUNS.has(code ?? "")) this.deps.tokens.revokeSession(session.id);
      if (this.deps.outbox && isTransientRunnerError(error) && runner.isConnected()) {
        const reconciled = await reconcileOperation(
          { repo: this.deps.repo, outbox: this.deps.outbox },
          session.id,
          runner,
        );
        if (
          reconciled.resolved &&
          (reconciled.outcome === "succeeded" ||
            (resumedDelivery && reconciled.outcome === "running"))
        ) {
          if (token) this.deps.tokens.revokeSession(session.id, token);
          setUnanswered(this.deps.repo, session.id, null);
          clearHostedModel(this.deps.repo, session.id);
          return {
            resumeToken:
              reconciled.outcome === "succeeded" ? (reconciled.resumeToken ?? null) : null,
          };
        }
        if (
          reconciled.resolved &&
          (reconciled.outcome === "uncertain" || reconciled.outcome === "reopens")
        ) {
          throw new UncertainOperationError();
        }
      } else if (!isTransientRunnerError(error)) {
        this.reservations?.releaseSpend(operationId);
        clearDispatched(this.deps.repo, session.id, operationId);
      }
      if (unansweredCode(error) && this.deps.repo.turnCount(session.id) > turnsBefore) {
        this.acknowledgeResumedDelivery(session.id, resumedDelivery);
        clearDispatched(this.deps.repo, session.id, operationId);
        this.deps.log?.(`session ${session.id}: ${errorMessage(error)}, but its turn started`);
        setUnanswered(this.deps.repo, session.id, null);
        return { resumeToken: null };
      }
      throw error;
    }
  }

  /** Whether the session was stopped or finished while the runner opened it. */
  private endedMeanwhile(id: string): boolean {
    const status = this.deps.repo.find(id)?.session.status;
    return status === "stopped" || status === "completed";
  }

  /**
   * Mark a session whose provider hides its conversations from its own apps as it goes
   * (`StoredStartMeta.vendorHistory`): from now on the runner-start sweep covers it.
   */
  private markVendorHistory(runner: RunnerPort, session: Session): void {
    const provider = runner.providers().find((p) => p.id === session.provider);
    if (!provider?.capabilities.vendorHistory) return;
    const meta = this.deps.repo.find(session.id)?.startMeta;
    if (!meta || meta.vendorHistory) return;
    this.deps.repo.setStartMeta(session.id, (m) => ({ ...(m ?? meta), vendorHistory: true }));
  }

  /**
   * Provider options for a start or resume: model, effort, autonomy, plan mode, cwd, the
   * Agent Rishi system prompt, and, given the session's MCP token, Agent Rishi's MCP server through the
   * runner's local proxy. A session still planning reopens in plan mode; one whose plan was
   * approved reopens at its permission level. A project that turned off `CI=true` for its
   * agents (`agentCiEnv`) sends `ciEnv: false`.
   */
  sessionOptions(session: Session, mcpToken: string | null = null): SessionOptions {
    const project = this.projectOf(session);
    const runner = runnerForSession(this.deps, session.id);
    const proxyUrl = runner.mcpProxyUrl();
    const mcpServers: McpServerConfig[] = [];
    if (proxyUrl && mcpToken) {
      mcpServers.push({
        transport: "http",
        name: MCP_SERVER_NAME,
        url: proxyUrl,
        headers: { Authorization: `Bearer ${mcpToken}` },
        toolTimeoutSec: 600,
        trusted: true,
      });
    }
    return SessionOptions.parse({
      sessionId: session.id,
      role: session.role,
      cwd: session.cwd,
      // The project's own folder, for config its worktree lacks (#643); a sandbox's runner works
      // in its own clone and can't see it.
      ...(project && !clonesWorkspaces(runner) ? { projectDir: project.path } : {}),
      model: session.model ?? undefined,
      effort: session.effort ?? undefined,
      autonomy: session.autonomy,
      planMode: session.planMode ?? false,
      resumeToken: session.resumeToken ?? undefined,
      systemPrompt: this.systemPrompt(session, project),
      // The orchestrator and PMs never write project code (§11.2). Agent sessions at the
      // `read_only` level carry it in `autonomy`, so it can change live.
      readOnly: session.role !== "agent" || Boolean(session.team?.permissions),
      agentRishiHome: this.deps.home,
      artifactsDir: this.deps.artifacts?.sessionDir(session.id),
      mcpServers,
      ...(hasOwnToolsOnly(project, session) ? { ownToolsOnly: true } : {}),
      ...(ownBranch(session) ? { ownBranch: ownBranch(session) } : {}),
      ...(project?.agentCiEnv === false ? { ciEnv: false } : {}),
      ...agentSandbox(this.deps.projects, project, runner),
      ...(session.connectionId ? { apiConnection: this.apiConnection(session, runner) } : {}),
      ...this.secretEnv(session, runner),
    });
  }

  /**
   * The Vault's environment secrets the session may use, read for this start only. They stay on
   * this computer: a remote or sandboxed runner gets none (`docs/security.md`, Runners).
   */
  private secretEnv(session: Session, runner: RunnerPort): Pick<SessionOptions, "env"> {
    if (clonesWorkspaces(runner) || isRemoteRunner(runner)) return {};
    const env = this.deps.secretEnv?.open(session) ?? {};
    return Object.keys(env).length > 0 ? { env } : {};
  }

  /**
   * A connection session's key and address, read from the Vault for this start only. Its key
   * goes only to a runner on this computer: a remote or sandboxed one is refused, and so is one
   * too old to open a session on a connection (it would open the CLI's own sign-in instead).
   * The connection is checked again here, so a start that waited still runs on what was chosen.
   */
  private apiConnection(session: Session, runner: RunnerPort) {
    if (clonesWorkspaces(runner) || isRemoteRunner(runner)) {
      throw new ServiceError(
        409,
        "connection_remote_runner",
        "API-key connections run only on this computer's runner for now",
      );
    }
    if (runner.apiConnections?.() !== true) {
      throw new ServiceError(
        409,
        "connection_runner_outdated",
        "The runner is too old to run a session on an API-key connection: restart Agent Rishi to update it",
      );
    }
    if (!this.deps.connections) {
      throw new ServiceError(409, "connections_unavailable", "Connections aren't available here");
    }
    return this.deps.connections.sessionConnection({
      id: session.id,
      connectionId: session.connectionId as string,
      role: session.role,
      projectId: session.projectId,
      model: session.model,
      team: session.team,
      limits: runner.modelLimits?.() === true,
    });
  }

  /**
   * The Agent Rishi system prompt, plus the token saver note at the session's level (#602). The note
   * goes only to providers with `capabilities.systemPrompt`, where it holds on resume and after
   * compaction; the others get Agent Rishi's prompt unchanged.
   */
  private systemPrompt(session: Session, project: Project | null): string {
    const base = agentRishiSystemPrompt(session, project);
    const settings = this.deps.tokenSaver?.();
    if (!settings) return base;
    const provider = runnerForSession(this.deps, session.id)
      .providers()
      .find((p) => p.id === session.provider);
    if (!provider?.capabilities.systemPrompt) return base;
    const note = tokenSaverNote(tokenSaverLevel(settings, session.role, session.projectId));
    return note ? `${base}\n\n${note}` : base;
  }

  /** A fork's workspace plan while its worktree doesn't exist yet (`ForkStart`). */
  private pendingForkStart(session: Session): ForkStart | null {
    if (session.worktreePath) return null;
    return this.deps.repo.find(session.id)?.startMeta?.forkStart ?? null;
  }

  /** The workspace a start asked for while it isn't prepared yet (`workspaceStart`). */
  private pendingWorkspaceStart(session: Session): { workspace: WorkspaceRequest } | null {
    const workspace = this.deps.repo.find(session.id)?.startMeta?.workspaceStart;
    return workspace ? { workspace } : null;
  }

  /**
   * Keep the workspace this start asks for until it is prepared (`workspaceStart`), before
   * anything can fail. A fork keeps its own plan (`forkStart`).
   */
  private keepWorkspaceStart(sessionId: string, opts: LaunchOptions): void {
    if (opts.fork) return;
    this.deps.repo.setStartMeta(sessionId, (m) => ({
      ...defaultMeta(opts.workspace),
      ...m,
      workspaceStart: opts.workspace,
    }));
  }

  /**
   * A handoff's brief that no start has delivered yet (§9). A session that has had a turn got
   * it already (a start that timed out after the runner took it), so it is dropped then.
   */
  private pendingBrief(sessionId: string): UserInput | null {
    const brief = this.deps.repo.find(sessionId)?.startMeta?.handoffBrief ?? null;
    if (brief && this.deps.repo.turnCount(sessionId) > 0) {
      this.briefDelivered(sessionId);
      return null;
    }
    return brief;
  }

  /** The brief reached the provider: later starts are plain resumes. */
  private briefDelivered(sessionId: string): void {
    this.deps.repo.setStartMeta(sessionId, (m) => ({
      ...(m ?? defaultMeta({ mode: "worktree" })),
      handoffBrief: null,
    }));
  }

  /** The session's project for its system prompt; null without one (or once it is gone). */
  private projectOf(session: Session): Project | null {
    if (!session.projectId) return null;
    try {
      return this.deps.projects.get(session.projectId);
    } catch {
      return null;
    }
  }

  private async requireRunner(runner: RunnerPort): Promise<void> {
    const ok = await runner.waitForConnection(this.deps.connectTimeoutMs ?? 15_000);
    if (!ok) throw runnerUnavailable(runner);
  }

  private async prepareWorkspace(
    runner: RunnerPort,
    session: Session,
    project: Project | null,
    req: WorkspaceRequest,
    fork?: LaunchFork,
  ): Promise<PreparedWorkspace> {
    if (!project) {
      mkdirSync(this.deps.orchestratorDir, { recursive: true });
      return plain(this.deps.orchestratorDir);
    }
    // A sandbox's runner works in its own clone, at a path it chooses (§9.1).
    if (clonesWorkspaces(runner)) {
      return prepareCloneWorkspace(this.deps.git, runner, session, project, req, {
        fork: fork !== undefined,
        gate: this.gate(runner),
      });
    }
    if (req.mode === "repo_root") return plain(project.path);
    const damaged = await this.repoDamagedFn?.(project.id, runner);
    if (damaged) throw new ServiceError(409, "repo_damaged", damaged);
    if (req.mode === "existing") {
      if (!req.path || !existsSync(req.path)) {
        throw new ServiceError(400, "workspace_missing", `Folder not found: ${req.path ?? ""}`);
      }
    }
    const path =
      req.mode === "existing"
        ? (req.path as string)
        : join(this.deps.worktreesDir, project.slug, session.id.slice(0, 8));
    const branch = req.detachedCommit
      ? undefined
      : (req.branch ??
        (req.mode === "worktree"
          ? `agent-rishi/${slugWords(session.title ?? session.purpose, 5, 40)}-${session.id.slice(0, 4)}`
          : undefined));
    const baseRef = req.baseRef ?? project.defaultBranch ?? undefined;
    // A new worktree of a GitHub project starts from the freshly fetched default branch when the
    // local one is merely behind (§9); the pull request still targets the default branch.
    const fetch =
      req.fetch ?? (project.kind === "github" && req.mode === "worktree" && !req.baseRef);
    try {
      const result = await runner.request(
        {
          name: "workspace.prepare",
          sessionId: session.id,
          repoPath: project.path,
          strategy: req.mode,
          path,
          branch,
          baseRef,
          ...(req.detachedCommit ? { detachedCommit: req.detachedCommit } : {}),
          setupCommands: req.setupCommands ?? [],
          ...(session.team?.permissions ? { runProjectSetup: false } : {}),
          seenSetups: seenSetups(this.deps.inbox, project),
          ...agentSandbox(this.deps.projects, project, runner),
          ...(fetch ? { fetch: true } : {}),
          ...restoreFrom(this.deps.repo, fork?.restoreCheckpoint),
        },
        PREPARE_TIMEOUT_MS,
      );
      const setupNote = await settleSetup(this.gate(runner), session, project, result);
      const offline = result.fetchStatus === "offline" ? result.fetchNote : undefined;
      return {
        cwd: result.cwd,
        worktreePath: req.mode === "worktree" || fork?.takeOverWorktree ? result.cwd : null,
        branch: result.branch,
        baseBranch: fork ? fork.baseBranch : (baseRef ?? null),
        fallback: null,
        setupNote: [setupNote, offline].filter(Boolean).join("\n") || null,
      };
    } catch (error) {
      // A fork needs its own worktree (the source's code); it never falls back to the root.
      if (
        fork ||
        req.detachedCommit ||
        session.team?.permissions?.rights.includes("write-code") ||
        runnerErrorCode(error) !== "not_implemented"
      )
        throw error;
      if (req.mode === "existing") return plain(path);
      return {
        ...plain(project.path),
        fallback: "This runner cannot create worktrees yet; the session runs in the repo root.",
      };
    }
  }
}
