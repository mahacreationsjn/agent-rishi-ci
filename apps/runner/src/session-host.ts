import { existsSync } from "node:fs";
import {
  type AgentEvent,
  DeltaRedactor,
  hideCut,
  type RunnerCommandOf,
  type RunnerEvent,
  type RunnerSessionInfo,
  redactDeep,
  type ToolKindRule,
  toolKindsDigest,
} from "@agent-rishi/contracts";
import {
  clearSandboxMark,
  connectionModel,
  openCodeConnectionModel,
  type ProviderRegistry,
  type ProviderSession,
  ProviderSessionError,
  withConnection,
} from "@agent-rishi/providers";
import { CommandError } from "./errors";
import { createCheckpoint, nextCheckpointIndex } from "./git/checkpoints";
import { cwdMissing, isWorkTree } from "./git/exec";
import { type Hosted, hiddenError, pumped, type SessionHostOptions, sleep } from "./hosted";
import { isClosing, notRunning, OpeningSession, stoppedWhileOpening } from "./opening-session";
import { agentSessionOptions, GivenSecrets } from "./session-env";

export { CommandError };

/** A steer during a compaction (the server answers the same when it knows first). */
const COMPACTING =
  "The conversation is being compacted, so there is no turn to steer. Send the message instead: it waits in the queue and goes once the compaction ends.";

/**
 * Owns live provider sessions on this runner and pumps their normalized events into the
 * journal (via `emit`). Sessions outlive server connections. Any number run concurrently.
 * When the cwd is a git work tree, the host writes turn checkpoints (§9): a baseline when
 * the session starts and one after every root-thread turn ends.
 */
export class SessionHost {
  private readonly sessions = new Map<string, Hosted>();
  /**
   * How a session closed for the owner's tool kinds is stopped: the runner's own stop (its
   * checks, browser context and leftover processes too). Default: the session alone.
   */
  policyStop: ((sessionId: string) => Promise<void>) | undefined;
  /** Utility jobs running, by the provider they run on. */
  private readonly utilityJobs = new Map<AbortController, string>();
  /** The owner's tool kinds (§7), as the server last sent them. */
  private toolKinds: { rules: ToolKindRule[]; digest: string } = {
    rules: [],
    digest: toolKindsDigest([]),
  };
  /** Sessions a `start` is opening, until they are hosted, and what came for them meanwhile. */
  private readonly opening = new Map<string, OpeningSession>();
  /** Another runner took this home over: its worktrees get no more checkpoints from here. */
  private checkpointsStopped = false;

  private readonly given = new GivenSecrets();
  /**
   * The API keys and environment secrets to hide, by session id (`GivenSecrets`): in every event
   * of that session before it reaches the journal or the server, and in every error its commands
   * answer with.
   */
  private readonly secrets = new Map<string, { values: string[]; deltas: DeltaRedactor }>();

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly emitRaw: (event: RunnerEvent) => void,
    private readonly opts: SessionHostOptions = {},
  ) {}

  /** Emit an event with its session's API key hidden in it (`docs/foundation.md` §3.4). */
  private emit(event: RunnerEvent): void {
    const secret = "sessionId" in event ? this.secrets.get(event.sessionId) : undefined;
    if (!secret) {
      this.emitRaw(event);
    } else if (event.kind === "agent") {
      for (const e of secret.deltas.push(event.event)) this.emitRaw({ ...event, event: e });
    } else {
      this.emitRaw(redactDeep(event, (s) => hideCut(s, secret.values)));
    }
  }

  /**
   * Run a command of a session, answering any error with the session's key hidden in it. The
   * key is taken first, so an error after the session ended (and forgot it) is hidden too.
   */
  async guarded<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const values = this.secrets.get(sessionId)?.values;
    try {
      return await run();
    } catch (error) {
      throw values ? hiddenError(error, values) : error;
    }
  }

  list(): RunnerSessionInfo[] {
    return [...this.sessions.entries()].map(([sessionId, h]) => ({
      sessionId,
      providerId: h.providerId,
      state: h.state,
      resumeToken: h.session.resumeToken() ?? null,
    }));
  }

  /** Working directories of hosted sessions, and busy checks. */
  cwds(): Map<string, string> {
    return new Map([...this.sessions.entries()].map(([id, h]) => [id, h.cwd]));
  }
  get running(): number {
    return [...this.sessions.values()].filter((h) => h.state === "running").length;
  }
  isProviderBusy(id: string): boolean {
    for (const h of this.sessions.values()) if (h.providerId === id) return true;
    for (const p of this.utilityJobs.values()) if (p === id) return true;
    return false;
  }

  /**
   * Open a provider session and host it. A session that is hosted, or still being opened by
   * an earlier start, is refused with `session_exists`: a second open would run the
   * conversation twice (one of them with an MCP token the server has retired).
   */
  async start(cmd: RunnerCommandOf<"session.start">): Promise<{ resumeToken: string | null }> {
    const values = this.given.add(cmd.options);
    try {
      return await this.open(cmd, values);
    } catch (error) {
      throw values.length > 0 ? hiddenError(error, values) : error;
    }
  }

  /**
   * The owner's tool kinds (`runner.toolKinds`, §7): every session takes them now, from its
   * next tool call; a provider that doesn't enforce them yet takes no change.
   */
  async setToolKinds(rules: readonly ToolKindRule[]): Promise<void> {
    // The same rules again (a reconnect, a repeated push) change nothing.
    if (toolKindsDigest(rules) === this.toolKinds.digest) return;
    this.toolKinds = { rules: [...rules], digest: toolKindsDigest(rules) };
    const applied: Promise<unknown>[] = [];
    for (const [id, hosted] of this.sessions) {
      // A provider whose own rules must change too (OpenCode's permissions) is waited for.
      // One that can't take them is closed: it would run without them.
      const stop = this.policyStop ?? ((sid: string) => this.stop(sid));
      applied.push(
        Promise.resolve()
          .then(() => hosted.session.setToolKinds?.(this.toolKinds.rules))
          .catch(() => stop(id))
          .catch(() => undefined),
      );
      // A session on a provider that can't enforce them is closed, whatever it is doing: a
      // turn it is starting or running could call a declared tool. Its next message is refused.
      if (rules.length > 0 && !this.enforcing(hosted.providerId) && hosted.state !== "closing") {
        void (this.policyStop ?? ((sid: string) => this.stop(sid)))(id).catch(() => undefined);
      }
    }
    // So is a utility job on one.
    if (rules.length > 0) {
      for (const [job, providerId] of this.utilityJobs) {
        if (!this.enforcing(providerId)) job.abort(new Error("Tool kinds were declared"));
      }
    }
    await Promise.all(applied);
  }

  /**
   * Refuse work on a provider that can't enforce the owner's tool kinds while any are declared
   * (`ProviderCapabilities.toolKinds`, §7): it would run a declared tool without the owner.
   */
  assertEnforced(providerId: string): void {
    if (this.toolKinds.rules.length === 0 || this.enforcing(providerId)) return;
    const name = this.registry.get(providerId)?.displayName ?? providerId;
    throw new CommandError(
      "tool_kinds_unenforced",
      `${name} can't make the MCP tools you declared kinds for ask you first, so it runs no sessions while any are declared. Use a provider that can, or remove the declarations.`,
    );
  }

  private enforcing(providerId: string): boolean {
    return this.registry.get(providerId)?.capabilities().toolKinds === true;
  }

  /**
   * A utility job (`provider.oneShot`) under the owner's tool kinds: refused on a provider that
   * can't enforce them while any are declared, and aborted if they are declared while it runs.
   */
  async utilityJob<T>(
    providerId: string,
    digest: string | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.assertToolKinds(digest);
    this.assertEnforced(providerId);
    const job = new AbortController();
    this.utilityJobs.set(job, providerId);
    try {
      return await run(job.signal);
    } finally {
      this.utilityJobs.delete(job);
    }
  }

  /** Refuse work sent with other tool kinds than this runner has: the server sends them first. */
  assertToolKinds(digest: string | undefined): void {
    if (digest === undefined || digest === this.toolKinds.digest) return;
    throw new CommandError("tool_kinds_stale", "This runner doesn't have the current tool kinds");
  }

  private async open(
    cmd: RunnerCommandOf<"session.start">,
    values: string[],
  ): Promise<{ resumeToken: string | null }> {
    if (this.sessions.has(cmd.sessionId) || this.opening.has(cmd.sessionId)) {
      throw new CommandError("session_exists", `Session ${cmd.sessionId} is already running`);
    }
    this.assertToolKinds(cmd.toolKindsDigest);
    const adapter = this.registry.get(cmd.providerId);
    if (adapter) this.assertEnforced(cmd.providerId);
    if (!adapter) {
      const available = this.registry.list().map((a) => a.id);
      throw new CommandError(
        "unknown_provider",
        `Provider ${cmd.providerId} is not available on this runner` +
          (available.length > 0 ? ` (available: ${available.join(", ")})` : ""),
      );
    }
    // A folder that isn't there (a host path sent to a sandbox, a removed worktree) is named as
    // such instead of failing later as a provider's `spawn ENOENT`.
    if (!existsSync(cmd.options.cwd)) throw cwdMissing(cmd.options.cwd);
    const opening = new OpeningSession();
    this.opening.set(cmd.sessionId, opening);
    if (values.length > 0) {
      this.secrets.set(cmd.sessionId, { values, deltas: new DeltaRedactor(values) });
    }
    let hosted: Hosted;
    // Opened with the runner's own tool kinds; ones that arrive while it opens follow below.
    const kinds = this.toolKinds;
    const receipts = this.opts.receipts;
    try {
      this.emit({ kind: "session.process", sessionId: cmd.sessionId, state: "starting" });
      receipts?.recordRunning(cmd.operationId);
      let opened: ProviderSession;
      try {
        opened = await adapter.openSession(
          agentSessionOptions(
            withConnection(cmd.providerId, { ...cmd.options, toolKinds: kinds.rules }),
          ),
        );
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        const message = hideCut(raw, values);
        if (!this.sessions.has(cmd.sessionId)) this.secrets.delete(cmd.sessionId);
        // How the provider classified it (a CLI too old, not signed in): the server keeps new
        // work off the provider instead of trying it again.
        const kind = error instanceof ProviderSessionError ? error.kind : undefined;
        receipts?.recordFailed(cmd.operationId, { code: "open_failed", message });
        this.emit({
          kind: "session.process",
          sessionId: cmd.sessionId,
          state: "crashed",
          error: { code: "open_failed", message, ...(kind ? { kind } : {}) },
        });
        throw new CommandError("open_failed", `Could not open the session: ${message}`);
      }
      if (!cmd.options.sandbox && ![...this.sessions.values()].some((s) => s.sandboxed)) {
        clearSandboxMark(cmd.options.cwd);
      }
      const checkpoints = cmd.checkpoints !== false && (await isWorkTree(cmd.options.cwd));
      // Declared while it opened, on a provider that can't enforce them: closed before it is
      // hosted, so nothing of it is left behind and the same id can start again later.
      try {
        // It takes the kinds declared meanwhile before it is hosted, or it doesn't run at all.
        let applied = kinds;
        while (this.toolKinds !== applied) {
          applied = this.toolKinds;
          await opened.setToolKinds?.(applied.rules);
        }
        this.assertEnforced(cmd.providerId);
        opening.assertNotStopped();
      } catch (error) {
        await opened.close().catch(() => undefined);
        this.secrets.delete(cmd.sessionId);
        const code = error instanceof CommandError ? error.code : "tool_kinds_unenforced";
        const message = hideCut((error as Error).message, values);
        receipts?.recordFailed(cmd.operationId, { code, message });
        this.emit(
          code === "session_stopped"
            ? {
                kind: "session.process",
                sessionId: cmd.sessionId,
                state: "exited",
                exitCode: 0,
                reason: "stopped",
              }
            : {
                kind: "session.process",
                sessionId: cmd.sessionId,
                state: "crashed",
                error: { code, message },
              },
        );
        throw new CommandError(code, message);
      }
      hosted = {
        providerId: cmd.providerId,
        session: opened,
        state: "idle",
        rootThreadId: undefined,
        cwd: cmd.options.cwd,
        sandboxed: cmd.options.sandbox !== undefined,
        checkpoints,
        checkpointChain: Promise.resolve(),
        configChain: Promise.resolve(),
        drainInterrupted: false,
        turnCutOff: false,
        ...(cmd.options.apiConnection
          ? { connectionModels: cmd.options.apiConnection.models ?? [] }
          : {}),
      };
      this.sessions.set(cmd.sessionId, hosted);
    } finally {
      this.opening.delete(cmd.sessionId);
      opening.settle(this.sessions.has(cmd.sessionId));
    }
    // Settings changed while it opened: they hold before its first turn, or there is none.
    const settings = Promise.all(
      opening.configured.map(({ cmd: change, done, failed }) =>
        this.configure(change).then(done, (error: unknown) => {
          failed(error);
          if (change.autonomy !== undefined || change.planMode !== undefined) throw error;
        }),
      ),
    );
    settings.catch(() => undefined);
    const { session, checkpoints } = hosted;
    if (checkpoints) this.checkpoint(cmd.sessionId, hosted, undefined, true);
    this.emit({ kind: "session.process", sessionId: cmd.sessionId, state: "ready" });
    void this.pump(cmd.sessionId, hosted);
    if (cmd.input) {
      // The baseline must capture the tree before the first turn touches it.
      await hosted.checkpointChain;
      // Declared while it opened: a provider that can't enforce them takes no turn, and closes.
      try {
        await settings;
        this.assertEnforced(cmd.providerId);
        if (isClosing(hosted)) throw stoppedWhileOpening();
      } catch (error) {
        await this.stop(cmd.sessionId).catch(() => undefined);
        this.recordFailed(cmd.sessionId, cmd.operationId, error);
        throw error;
      }
      try {
        await session.send(cmd.input);
        this.acknowledgeDelivery(cmd.sessionId, cmd.input);
      } catch (error) {
        this.recordFailed(cmd.sessionId, cmd.operationId, error);
        throw error;
      }
    } else await settings.catch(() => undefined);
    const resumeToken = session.resumeToken() ?? null;
    receipts?.recordSucceeded(cmd.operationId, resumeToken);
    return { resumeToken };
  }

  async send(cmd: RunnerCommandOf<"session.send">): Promise<void> {
    const hosted = this.get(cmd.sessionId);
    this.assertToolKinds(cmd.toolKindsDigest);
    this.assertEnforced(hosted.providerId);
    await hosted.checkpointChain;
    // A message's turn is work, never a compaction.
    const compactPending = hosted.compactPending;
    hosted.compactPending = false;
    // Declared while it waited for its checkpoint.
    this.assertEnforced(hosted.providerId);
    const receipts = this.opts.receipts;
    receipts?.recordRunning(cmd.operationId);
    try {
      await hosted.session.send(cmd.input);
      this.acknowledgeDelivery(cmd.sessionId, cmd.input);
      receipts?.recordSucceeded(cmd.operationId);
    } catch (error) {
      // The server queues the message behind the running turn instead of failing the session.
      if (error instanceof ProviderSessionError && error.code === "turn_running") {
        hosted.compactPending = compactPending;
        receipts?.clear(cmd.operationId);
        throw new CommandError("turn_running", error.message);
      }
      this.recordFailed(cmd.sessionId, cmd.operationId, error);
      throw error;
    }
  }

  /** Record a failed command, without the connection's key, which the provider may repeat. */
  private recordFailed(sessionId: string, operationId: string | undefined, error: unknown): void {
    this.opts.receipts?.recordFailed(operationId, {
      code: error instanceof CommandError ? error.code : "command_failed",
      message: hideCut((error as Error).message, this.secrets.get(sessionId)?.values ?? []),
    });
  }

  private acknowledgeDelivery(
    sessionId: string,
    input: RunnerCommandOf<"session.send">["input"],
  ): void {
    if (input.deliveryId)
      this.emit({ kind: "session.delivery", sessionId, messageId: input.deliveryId });
  }

  async steer(cmd: RunnerCommandOf<"session.steer">): Promise<void> {
    const hosted = this.get(cmd.sessionId);
    const { session } = hosted;
    if (!session.steer) throw new CommandError("unsupported", "This provider cannot steer turns");
    this.assertToolKinds(cmd.toolKindsDigest);
    this.assertEnforced(hosted.providerId);
    // A compaction has no conversation turn to fold a message into (Codex refuses outright).
    if (hosted.compactPending || hosted.compactTurnId) {
      throw new CommandError("compacting", COMPACTING);
    }
    const receipts = this.opts.receipts;
    receipts?.recordRunning(cmd.operationId);
    try {
      await session.steer(cmd.input);
      this.acknowledgeDelivery(cmd.sessionId, cmd.input);
      receipts?.recordSucceeded(cmd.operationId);
    } catch (error) {
      if (error instanceof ProviderSessionError && error.code === "steer_thread_lost") {
        receipts?.clear(cmd.operationId);
        throw new CommandError(error.code, error.message);
      }
      this.recordFailed(cmd.sessionId, cmd.operationId, error);
      throw error;
    }
  }

  async interrupt(sessionId: string): Promise<void> {
    await this.get(sessionId).session.interrupt();
  }

  /**
   * Compact the conversation now, as a turn of its own (`capabilities.compact`). The turn it
   * starts goes out marked `kind: "compact"`, whichever provider runs it.
   */
  async compact(sessionId: string, toolKindsDigest?: string, operationId?: string): Promise<void> {
    const hosted = this.get(sessionId);
    this.assertToolKinds(toolKindsDigest);
    if (!hosted.session.compact) {
      throw new CommandError("unsupported", "This provider cannot compact a conversation");
    }
    this.assertEnforced(hosted.providerId);
    await hosted.checkpointChain;
    this.assertEnforced(hosted.providerId);
    hosted.compactPending = true;
    const receipts = this.opts.receipts;
    receipts?.recordRunning(operationId);
    try {
      await hosted.session.compact();
      receipts?.recordSucceeded(operationId);
    } catch (error) {
      // As for a message: the server tells the user a turn is running. Refused before it
      // started, so the next turn isn't the compaction.
      if (error instanceof ProviderSessionError && error.code === "turn_running") {
        hosted.compactPending = false;
        receipts?.clear(operationId);
        throw new CommandError("turn_running", error.message);
      }
      // After any other failure the provider may have started (and ended) its turn already:
      // once the pump has seen what it emitted, that turn has taken the mark. No compaction is
      // coming, so a turn the provider starts on its own later is work, and can be steered.
      await pumped();
      hosted.compactPending = false;
      this.recordFailed(sessionId, operationId, error);
      throw error;
    }
  }

  /**
   * Model/effort for the next turn, the autonomy level and plan mode, when the provider can
   * change them live. One change of a session at a time, in the order they came, so an earlier
   * one that takes long never undoes a later one. For a session that is still opening they wait
   * until it is hosted, and hold before its first turn.
   */
  configure(cmd: RunnerCommandOf<"session.configure">): Promise<void> {
    const opening = this.opening.get(cmd.sessionId);
    if (opening) return opening.configure(cmd);
    const hosted = this.sessions.get(cmd.sessionId);
    if (!hosted) return Promise.reject(notRunning(cmd.sessionId));
    const applied = hosted.configChain.then(() => this.applySettings(hosted, cmd));
    hosted.configChain = applied.catch(() => undefined);
    return applied;
  }

  /** The permission level and plan mode first: a refused model must not keep them back. */
  private async applySettings(hosted: Hosted, cmd: RunnerCommandOf<"session.configure">) {
    const { session } = hosted;
    if (cmd.autonomy !== undefined && !session.setAutonomy) {
      throw new CommandError("unsupported", "This provider cannot change autonomy live");
    }
    if (cmd.planMode !== undefined && !session.setPlanMode) {
      throw new CommandError("unsupported", "This provider has no plan mode");
    }
    if (cmd.autonomy !== undefined) await session.setAutonomy?.(cmd.autonomy);
    if (cmd.planMode !== undefined) await session.setPlanMode?.(cmd.planMode);
    const change: { model?: string | null; effort?: typeof cmd.effort } = {};
    if (cmd.model !== undefined) change.model = this.connectionModelChange(hosted, cmd.model);
    if (cmd.effort !== undefined) change.effort = cmd.effort;
    const modelOrEffort = Object.keys(change).length > 0;
    if (modelOrEffort && !session.configure) {
      throw new CommandError("unsupported", "This provider cannot change model or effort live");
    }
    if (modelOrEffort) await session.configure?.(change);
  }

  /**
   * A model change for a session on a connection: only one the connection lists, since a CLI
   * would switch to any model it knows, signed in or not. OpenCode names it under the
   * connection's own provider. Other sessions' changes pass as they are.
   */
  private connectionModelChange(hosted: Hosted, model: string | null): string | null {
    if (!hosted.connectionModels) return model;
    const id = connectionModel(model ?? undefined, hosted.connectionModels);
    if (!id || !hosted.connectionModels.includes(id)) {
      throw new CommandError(
        "connection_model_unknown",
        "This session runs on a connection: choose one of the models it lists",
      );
    }
    return hosted.providerId === "opencode" ? openCodeConnectionModel(id) : id;
  }

  async respond(cmd: RunnerCommandOf<"session.respond">): Promise<void> {
    try {
      await this.get(cmd.sessionId).session.respond(cmd.requestId, cmd.response);
    } catch (error) {
      // An answer the asker can't take (a form's "five" for a number): the request stays open
      // and the message says what fits.
      if (error instanceof ProviderSessionError && error.code === "invalid_answer") {
        throw new CommandError("invalid_answer", error.message);
      }
      throw error;
    }
  }

  async stop(sessionId: string, reason: "stopped" | "runner_exit" = "stopped"): Promise<void> {
    // One that is still opening closes as soon as it has, before its first turn.
    const opening = this.opening.get(sessionId);
    if (opening) {
      opening.stopped = true;
      await opening.settled;
      if (!this.sessions.has(sessionId)) return;
    }
    const hosted = this.get(sessionId);
    if (hosted.state === "running" && reason === "runner_exit") hosted.turnCutOff = true;
    hosted.closeReason ??= reason;
    hosted.state = "closing";
    await hosted.session.close();
    await hosted.checkpointChain;
  }

  /**
   * Write no more checkpoints, including any still queued (#615): another runner took this home
   * over and may run the same sessions in the same worktrees, so their checkpoint refs are its.
   */
  stopCheckpoints(): void {
    this.checkpointsStopped = true;
  }

  async closeAll(): Promise<void> {
    await Promise.all(
      [...this.sessions.keys()].map((id) => this.stop(id, "runner_exit").catch(() => undefined)),
    );
  }

  /**
   * Let running turns finish (up to `timeoutMs`), interrupt whatever is still running,
   * and wait for pending checkpoints. Sessions stay open (resumable) until `closeAll`.
   */
  async drain(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.running > 0 && Date.now() < deadline) await sleep(100);
    const stuck = [...this.sessions.values()].filter((h) => h.state === "running");
    for (const h of stuck) h.drainInterrupted = true;
    await Promise.all(stuck.map((h) => h.session.interrupt().catch(() => undefined)));
    const settle = Date.now() + 5_000;
    while (this.running > 0 && Date.now() < settle) await sleep(50);
    await Promise.all([...this.sessions.values()].map((h) => h.checkpointChain));
  }

  /**
   * Wait until every pending checkpoint of a session has been written, including any queued
   * while waiting (tests, drain, `checkpoint.list` with `settled`). A session this runner
   * doesn't host has none pending.
   */
  async settled(sessionId: string): Promise<void> {
    for (;;) {
      const chain = this.sessions.get(sessionId)?.checkpointChain;
      if (!chain) return;
      await chain;
      if (this.sessions.get(sessionId)?.checkpointChain === chain) return;
    }
  }

  private get(sessionId: string): Hosted {
    const hosted = this.sessions.get(sessionId);
    if (!hosted) throw notRunning(sessionId);
    return hosted;
  }

  /**
   * Queue a checkpoint. The baseline (index 0) is only written when the session has none
   * yet, so a resumed session continues its numbering.
   */
  private checkpoint(sessionId: string, hosted: Hosted, turnId?: string, baseline = false): void {
    hosted.checkpointChain = hosted.checkpointChain.then(async () => {
      if (this.checkpointsStopped) return;
      try {
        const index = await nextCheckpointIndex(hosted.cwd, sessionId);
        if (baseline && index > 0) return;
        const cp = await createCheckpoint(hosted.cwd, sessionId, index, turnId);
        this.emit({
          kind: "checkpoint.created",
          sessionId,
          index: cp.index,
          ref: cp.ref,
          commit: cp.commit,
          ...(turnId ? { turnId } : {}),
        });
      } catch (error) {
        this.opts.log?.(`checkpoint failed for ${sessionId}: ${(error as Error).message}`);
      }
    });
  }

  private async pump(sessionId: string, hosted: Hosted): Promise<void> {
    try {
      for await (const raw of hosted.session.events) {
        const event = this.rewrite(hosted, raw);
        // Track first: a turn's end queues its checkpoint before the server hears the turn
        // ended, so anything it asks after that (`settled`) waits for that checkpoint.
        this.track(sessionId, hosted, event);
        this.emit({ kind: "agent", sessionId, event });
      }
      await hosted.checkpointChain;
      this.emit({
        kind: "session.process",
        sessionId,
        state: "exited",
        exitCode: 0,
        reason: hosted.closeReason ?? "ended",
        ...(hosted.closeReason === "runner_exit"
          ? { interruptedTurn: hosted.turnCutOff || hosted.drainInterrupted }
          : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emit({
        kind: "session.process",
        sessionId,
        state: "crashed",
        error: { code: "provider_crashed", message },
      });
    } finally {
      this.sessions.delete(sessionId);
      this.secrets.delete(sessionId);
    }
  }

  /**
   * A drain-interrupted root turn is reported as cut off by a runner restart, and the root turn
   * a compaction starts is marked as one.
   */
  private rewrite(hosted: Hosted, event: AgentEvent): AgentEvent {
    // OpenCode names a connection's model `rishi-connection/<id>`; the session keeps the id.
    if (hosted.connectionModels && event.type === "session.updated" && event.model) {
      return { ...event, model: connectionModel(event.model, hosted.connectionModels) };
    }
    if (
      hosted.compactPending &&
      event.type === "turn.started" &&
      event.threadId === hosted.rootThreadId
    ) {
      hosted.compactPending = false;
      hosted.compactTurnId = event.turnId;
      return { ...event, kind: "compact" };
    }
    if (
      hosted.drainInterrupted &&
      event.type === "turn.interrupted" &&
      event.threadId === hosted.rootThreadId
    ) {
      return { ...event, reason: "runner_restart" };
    }
    return event;
  }

  private track(sessionId: string, hosted: Hosted, event: AgentEvent): void {
    if (event.type === "thread.started" && !event.thread.parentThreadId) {
      hosted.rootThreadId = event.thread.id;
    }
    const onRoot = "threadId" in event && event.threadId === hosted.rootThreadId;
    if (!onRoot) return;
    if (event.type === "turn.started" && hosted.state !== "closing") hosted.state = "running";
    if (
      event.type === "turn.completed" ||
      event.type === "turn.failed" ||
      event.type === "turn.interrupted"
    ) {
      if (hosted.state !== "closing") hosted.state = "idle";
      if (hosted.compactTurnId === event.turnId) hosted.compactTurnId = undefined;
      if (hosted.checkpoints) this.checkpoint(sessionId, hosted, event.turnId);
    }
  }
}
