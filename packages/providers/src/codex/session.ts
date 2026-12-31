import { randomUUID } from "node:crypto";
import type {
  AgentEvent,
  AutonomyLevel,
  RuntimeResponse,
  SessionOptions,
  UserInput,
} from "@agent-rishi/contracts";
import { type ProviderSession, ProviderSessionError, type SessionConfigChange } from "../adapter";
import { ApprovalBroker } from "../approvals";
import { AsyncQueue } from "../async-queue";
import { sessionRisk } from "../policy/session-risk";
import { AnsweredModels } from "../util/answered-models";
import { interruptWithDeadline } from "../util/interrupt";
import { explicitModel } from "../util/model";
import { tailOf } from "../util/text";
import { handleServerRequest } from "./approvals";
import {
  codexConfigOverrides,
  codexEffort,
  codexPolicy,
  codexSandboxPolicy,
  sandboxMismatch,
  toCodexInput,
} from "./config";
import { isThreadNotFound } from "./history";
import { assertCodexKeyPinned } from "./key-pin";
import { CodexEventMapper } from "./mapper";
import { startAppServer } from "./process";
import type { ServerNotification } from "./protocol";
import type { Model, TurnStartParams } from "./protocol/v2";
import { configuredServers, denyServerRequest } from "./restricted";
import type { CodexRpc } from "./rpc";
import type { CodexSessionConfig } from "./session-config";
import { openCodexThread, startTurn } from "./thread-open";
import { ThreadParking } from "./thread-parking";
import { PatchPaths, PendingNotices, unsentMessage } from "./turn-events";
import { TurnStartWatch } from "./turn-start-watch";
import { turnModel, userExcludes } from "./user-config";

/** The permission levels, from the least to the most an agent may do. */
const LEVELS: readonly AutonomyLevel[] = ["read_only", "supervised", "auto", "full"];

/** Re-exported for callers that know it from here. */
export { codexEffort };

/**
 * A Codex session over `codex app-server` (§7.2): one app-server process and one thread per
 * session. If the process exits, the next `send()` restarts it and resumes the thread.
 *
 * The Codex apps list every thread in the user's Codex home as the user's own recents, so the
 * thread is archived whenever no turn of it runs: when a turn ends and when the session closes
 * (`./history`). Archiving unloads it, so the next `send()` unarchives and resumes it first,
 * whatever the archive answered: one that ran out of time may still have gone through. A
 * `turn/start` that finds the thread unloaded anyway reopens it and is tried once more. A
 * session whose agent spawned Codex sub-agents is only archived when it closes: unloading the
 * thread could cut off agents a later turn still talks to. A failed `turn/start` archives it
 * too, and so does an app-server that dies with the thread open (through a short-lived one).
 */
export class CodexSession implements ProviderSession {
  readonly events = new AsyncQueue<AgentEvent>();
  private readonly mapper: CodexEventMapper;
  private readonly broker: ApprovalBroker;
  private rpc: CodexRpc | undefined;
  private starting: Promise<CodexRpc> | undefined;
  private turnPending = false;
  /** Model/effort changes from `configure`, applied on every following turn. */
  private nextTurn: SessionConfigChange = {};
  /** Current autonomy; every `turn/start` carries it (`setAutonomy` changes it). */
  private autonomy: AutonomyLevel;
  private closed = false;
  /** The model the thread started with (the user's Codex config when none was chosen). */
  private threadModel: string | undefined;
  private readonly patches = new PatchPaths();
  private readonly notices = new PendingNotices();
  /** Keeps the thread archived between turns. */
  private readonly parking: ThreadParking;
  /** Root turns Codex starts (`turn/started` on the session's thread): `compact` waits on it. */
  private readonly rootTurns = new TurnStartWatch();
  /** A message or compaction with no turn of Codex's yet; `stopped` once Stop was pressed. */
  private preparing: { stopped: boolean } | undefined;
  /** App-servers Agent Rishi itself is done with: their exit is no news. */
  private readonly retired = new WeakSet<CodexRpc>();
  /** Codex names a thread's model when it opens it and when it switches (`model/rerouted`). */
  private readonly answers = new AnsweredModels("cli");
  /** The level went down while agents exist that keep the one they were spawned at. */
  private agentsOutrank = false;

  constructor(
    private readonly opts: SessionOptions,
    private readonly config: CodexSessionConfig,
  ) {
    const emit = (event: AgentEvent) => {
      const rootTurnEnded =
        (event.type === "turn.completed" ||
          event.type === "turn.failed" ||
          event.type === "turn.interrupted") &&
        event.threadId === this.mapper.rootThreadId;
      if (rootTurnEnded) this.turnPending = false;
      if (event.type === "session.updated" && event.model) this.answers.note(event.model);
      this.events.push(this.answers.stamp(event));
      if (rootTurnEnded && !this.dropAgents()) this.park();
    };
    this.mapper = new CodexEventMapper(opts.sessionId, emit, {
      // An agent Stop cancelled before it ran started a turn after all: stop that too.
      stopTurn: (codexThreadId, turnId) => void this.stopSubagentTurn(codexThreadId, turnId),
    });
    this.mapper.codexThreadId = opts.resumeToken;
    this.broker = new ApprovalBroker(emit);
    this.autonomy = opts.autonomy;
    this.parking = new ThreadParking(config, opts.env);
  }

  /** Start the app-server and the thread. Called by the adapter before returning the session. */
  async start(): Promise<void> {
    this.events.push({ type: "thread.started", thread: { id: this.mapper.rootThreadId } });
    await this.ensureServer();
  }

  resumeToken(): string | undefined {
    return this.mapper.codexThreadId;
  }

  /** Model/effort applied from the next `turn/start` on (Codex takes both per turn). */
  async configure(change: SessionConfigChange): Promise<void> {
    this.nextTurn = { ...this.nextTurn, ...change };
  }

  /**
   * Autonomy from the next `turn/start` on, as approval-policy and sandbox overrides. A running
   * turn keeps the policy it started with (the app-server fixes it per turn). Sub-agents have
   * threads of their own, whose policy no later turn changes: a lower level ends them, once the
   * running turn is over (`dropAgents`).
   */
  async setAutonomy(level: AutonomyLevel): Promise<void> {
    const lower = LEVELS.indexOf(level) < LEVELS.indexOf(this.autonomy);
    this.autonomy = level;
    if (lower && this.mapper.hasSubagents()) this.agentsOutrank = true;
    if (!this.turnPending && !this.mapper.currentTurnId) this.dropAgents();
  }

  /**
   * End agents that would work on at a higher level than the session's: app-server is closed with
   * all of them, and the next message starts another that opens the session's own thread only.
   * True when it did (the thread is then archived too).
   */
  private dropAgents(): boolean {
    const rpc = this.rpc;
    const threadId = this.mapper.codexThreadId;
    if (!this.agentsOutrank || this.closed || !rpc || rpc.isClosed || !threadId) return false;
    this.agentsOutrank = false;
    this.retired.add(rpc);
    this.rpc = undefined;
    this.broker.cancelAll();
    this.mapper.endAll({ type: "interrupted" });
    this.parking.retire(rpc, threadId);
    return true;
  }

  async send(input: UserInput): Promise<void> {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
    if (this.turnPending || this.mapper.currentTurnId) {
      throw new ProviderSessionError("turn_running", "A turn is already running");
    }
    this.turnPending = true;
    const pending = { stopped: false };
    this.preparing = pending;
    try {
      const rpc = await this.ensureServer();
      await this.unpark(rpc);
      const model = await turnModel(rpc, this.nextTurn.model);
      const inUse = model ?? explicitModel(this.opts.model) ?? this.threadModel;
      const effort = codexEffort(
        this.nextTurn.effort !== undefined ? (this.nextTurn.effort ?? undefined) : this.opts.effort,
        inUse ? this.config.modelEfforts?.(inUse) : undefined,
      );
      const clientUserMessageId = this.mapper.clientMessageId(input);
      // Closed while it started (a stop, or the owner's tool kinds declared, §7): no turn.
      this.assertOpen();
      if (pending.stopped) {
        this.endUnsent(input);
        return;
      }
      const params: TurnStartParams = {
        threadId: this.threadId(),
        input: toCodexInput(input),
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
        ...(effort ? { effort } : {}),
        ...(model !== undefined ? { model } : {}),
        // Every turn, not only after a change: a thread Codex still has loaded keeps the
        // sandbox it had through `thread/resume`, so only the turn's own override is certain.
        ...this.policyOverride(),
      };
      const res = await startTurn(rpc, params, async () => {
        // Reopened only for a session still open, and checked again before the retry (§7).
        this.assertOpen();
        await this.openThread(rpc);
        this.assertOpen();
        return this.threadId();
      });
      this.mapper.beginTurn(res.turn.id);
      this.preparing = undefined;
      if (pending.stopped) await this.interrupt();
    } catch (error) {
      this.turnPending = false;
      // No turn started (a failed start): the thread may be open again, so archive it.
      if (!this.mapper.currentTurnId) this.park();
      if (pending.stopped && !this.closed) {
        this.endUnsent(input);
        return;
      }
      throw error;
    } finally {
      if (this.preparing === pending) this.preparing = undefined;
    }
  }

  /** Stopped before Codex had the message: a turn that shows it and ends at once. */
  private endUnsent(input: UserInput): void {
    const turnId = `turn-${randomUUID()}`;
    this.mapper.beginTurn(turnId);
    this.events.push(unsentMessage(this.mapper.rootThreadId, turnId, input));
    this.mapper.endTurn({ type: "interrupted" }, turnId);
  }

  /**
   * Compact the thread now (`thread/compact/start`): Codex runs it as a turn of its own, which
   * arrives as `turn/started`, a `contextCompaction` item and `turn/completed`. Resolves once that
   * turn has started; when Codex accepts the request but starts no turn in time, the session is
   * free again and it rejects, so a compaction that never came can't hold the session.
   */
  async compact(): Promise<void> {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
    if (this.turnPending || this.mapper.currentTurnId) {
      throw new ProviderSessionError("turn_running", "A turn is already running");
    }
    this.turnPending = true;
    const pending = { stopped: false };
    this.preparing = pending;
    try {
      const rpc = await this.ensureServer();
      await this.unpark(rpc);
      const before = this.rootTurns.count;
      this.assertOpen();
      if (pending.stopped) {
        this.turnPending = false;
        this.park();
        return;
      }
      await rpc.request("thread/compact/start", { threadId: this.threadId() });
      const timeoutMs = this.config.turnStartTimeoutMs ?? 10_000;
      if (!(await this.rootTurns.startedSince(before, timeoutMs))) {
        throw new ProviderSessionError(
          "compact_failed",
          "Codex didn't start compacting the thread",
        );
      }
      this.preparing = undefined;
      if (pending.stopped) await this.interrupt();
    } catch (error) {
      if (!this.mapper.currentTurnId) {
        this.turnPending = false;
        this.park();
      }
      throw error;
    } finally {
      if (this.preparing === pending) this.preparing = undefined;
    }
  }

  async steer(input: UserInput): Promise<void> {
    const turnId = this.mapper.currentTurnId;
    if (!turnId || !this.rpc) throw new ProviderSessionError("no_turn", "No turn is running");
    const clientUserMessageId = this.mapper.clientMessageId(input);
    try {
      await this.rpc.request("turn/steer", {
        threadId: this.threadId(),
        input: toCodexInput(input),
        expectedTurnId: turnId,
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
      });
    } catch (error) {
      if (!isThreadNotFound(error)) throw error;
      if (this.mapper.currentTurnId === turnId) {
        this.mapper.endTurn({ type: "interrupted" }, turnId);
      }
      throw new ProviderSessionError("steer_thread_lost", "Codex no longer has this thread loaded");
    }
  }

  /**
   * Stop the running turn and every sub-agent: Stop means the whole session, so the agents it
   * spawned stop too, also once the session's own turn has ended. Running sub-agent turns are
   * interrupted; agents with no turn yet (a pending spawn) are cancelled, and a turn one of
   * them starts before the session's next turn is interrupted when it starts. Each turn that
   * app-server doesn't end in time (or never answers `turn/interrupt` for) is closed as
   * interrupted anyway; a deadline only closes that same turn, never later work.
   */
  async interrupt(): Promise<void> {
    // No turn yet: it is stopped as soon as there is one, or never sent.
    if (this.preparing && !this.mapper.currentTurnId) this.preparing.stopped = true;
    const rpc = this.rpc;
    if (!rpc) return;
    const turnId = this.mapper.currentTurnId;
    const children = this.mapper.stopSubagents();
    if (!turnId && children.length === 0) return;
    this.broker.cancelAll();
    const stops = children.map((c) => this.stopSubagentTurn(c.codexThreadId, c.turnId));
    if (turnId) {
      stops.push(
        interruptWithDeadline(
          () => rpc.request("turn/interrupt", { threadId: this.threadId(), turnId }),
          this.interruptTimeoutMs(),
          () => {
            if (this.mapper.currentTurnId === turnId)
              this.mapper.endTurn({ type: "interrupted" }, turnId);
          },
        ),
      );
    }
    await Promise.all(stops);
  }

  /** Interrupt one sub-agent turn, closing it at the deadline if it is still that turn. */
  private stopSubagentTurn(codexThreadId: string, turnId: string): Promise<void> {
    const rpc = this.rpc;
    if (!rpc) return Promise.resolve();
    return interruptWithDeadline(
      () => rpc.request("turn/interrupt", { threadId: codexThreadId, turnId }),
      this.interruptTimeoutMs(),
      () => this.mapper.endSubagentTurn(codexThreadId, turnId, { type: "interrupted" }),
    );
  }

  private interruptTimeoutMs(): number {
    return this.config.interruptTimeoutMs ?? 10_000;
  }

  async respond(requestId: string, response: RuntimeResponse): Promise<void> {
    this.broker.respond(requestId, response);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.broker.cancelAll();
    const running = this.mapper.runningTurns();
    this.mapper.endAll({ type: "interrupted" });
    this.events.close();
    const rpc = this.rpc;
    const threadId = this.mapper.codexThreadId;
    // Nothing works on while the thread is put away; what still asks is refused (`boot`).
    if (rpc && !rpc.isClosed) {
      for (const turn of running) rpc.request("turn/interrupt", turn).catch(() => undefined);
    }
    await this.parking.close(rpc, threadId);
    await rpc?.close();
  }

  // ---------------------------------------------------------------- internals

  private assertOpen(): void {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
  }

  /** Session options with the current autonomy (a restarted app-server resumes with it). */
  private currentOptions(): SessionOptions {
    return { ...this.opts, autonomy: this.autonomy };
  }

  /** `turn/start` overrides that carry the current autonomy (§11.2). */
  private policyOverride(): Pick<TurnStartParams, "approvalPolicy" | "sandboxPolicy"> {
    const opts = this.currentOptions();
    return {
      approvalPolicy: codexPolicy(opts.autonomy, opts.readOnly).approvalPolicy,
      sandboxPolicy: codexSandboxPolicy(opts),
    };
  }

  private threadId(): string {
    const id = this.mapper.codexThreadId;
    if (!id) throw new ProviderSessionError("not_started", "Codex thread is not started");
    return id;
  }

  private ensureServer(): Promise<CodexRpc> {
    if (this.rpc && !this.rpc.isClosed) return Promise.resolve(this.rpc);
    this.starting ??= this.boot().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  /**
   * A root turn ended: archive the thread so the Codex apps don't list it, unless the session is
   * closing (close archives it), app-server is gone, or the agent spawned sub-agents.
   */
  private park(): void {
    const rpc = this.rpc;
    const threadId = this.mapper.codexThreadId;
    if (this.closed || !rpc || rpc.isClosed || !threadId) return;
    if (!this.mapper.hasSubagents()) this.parking.park(rpc, threadId);
  }

  /** Before a turn: the thread open again on `rpc` when it was archived after the last one. */
  private async unpark(rpc: CodexRpc): Promise<void> {
    if (await this.parking.unpark(rpc)) await this.openThread(rpc);
  }

  private async boot(): Promise<CodexRpc> {
    // Before every start: the agent may have changed the project's config since the last one.
    if (this.opts.apiConnection) assertCodexKeyPinned(this.opts.cwd);
    const risk = sessionRisk(this.opts);
    this.agentsOutrank = false; // The agents of the last process ended with it.
    let started: CodexRpc | undefined;
    const { rpc } = await startAppServer(
      this.config.executable,
      {
        onNotification: (n) => this.onNotification(n),
        onRequest: (req) => {
          if (this.closed || (started && this.retired.has(started))) return denyServerRequest(req);
          return handleServerRequest(req, {
            broker: this.broker,
            risk,
            autonomy: () => (this.opts.readOnly ? "read_only" : this.autonomy),
            ownToolsOnly: this.opts.ownToolsOnly,
            ctx: (threadId, turnId) => this.mapper.requestCtx(threadId, turnId),
            filePaths: this.patches.of,
          });
        },
        onExit: (code, stderr) => this.onExit(code, stderr, started),
      },
      { env: this.opts.env, cwd: this.opts.cwd },
    );
    started = rpc;
    // Closed while app-server started: it is shut down, and never gets a thread or a turn.
    if (this.closed) {
      await rpc.close();
      throw new ProviderSessionError("closed", "Session is closed");
    }
    this.rpc = rpc;
    // The thread may still be archived through a short-lived app-server after a crash.
    await this.parking.settled();
    await this.openThread(rpc, { report: true });
    this.assertOpen();
    if (this.config.onModels) {
      rpc.request<{ data: Model[] }>("model/list", {}).then(
        (r) => this.config.onModels?.(r.data),
        () => {},
      );
    }
    return rpc;
  }

  /**
   * Resume the session's thread on `rpc` (unarchived first), or start one. `session.updated`
   * reports the thread: always with `report`, else only when it is a different thread.
   */
  private async openThread(rpc: CodexRpc, { report = false } = {}): Promise<void> {
    const opts = this.currentOptions();
    const { approvalPolicy, sandbox } = codexPolicy(opts.autonomy, opts.readOnly);
    const resumeId = this.mapper.codexThreadId;
    const excluded = opts.apiConnection ? await userExcludes(rpc, opts.cwd) : [];
    const configured = opts.ownToolsOnly
      ? await configuredServers((method, params) => rpc.request(method, params), opts.cwd)
      : [];
    const res = await openCodexThread(
      rpc,
      resumeId,
      {
        cwd: this.opts.cwd,
        approvalPolicy,
        sandbox,
        config: codexConfigOverrides(opts, undefined, excluded, configured),
        // "Default" is left out; openCodexThread replaces it when the account lacks it.
        ...(explicitModel(this.opts.model) ? { model: explicitModel(this.opts.model) } : {}),
        ...(this.opts.systemPrompt ? { developerInstructions: this.opts.systemPrompt } : {}),
      },
      (message, code) => this.notices.add(message, code),
      { skipDefaultModelCheck: Boolean(opts.apiConnection) },
    );
    if (res.replacedModel) this.nextTurn.model ??= res.replacedModel;
    this.parking.opened(rpc);
    const mismatch = sandboxMismatch(sandbox, res.sandbox);
    if (mismatch) this.notices.add(mismatch, "sandbox_mismatch");
    this.mapper.codexThreadId = res.thread.id;
    this.threadModel = res.model || undefined;
    this.answers.note(res.model);
    if (report || res.thread.id !== resumeId) {
      this.events.push({ type: "session.updated", resumeToken: res.thread.id, model: res.model });
    }
  }

  private onNotification(n: ServerNotification): void {
    this.patches.note(n);
    if (n.method === "turn/started" && this.notices.any) {
      const turnId = n.params.turn.id;
      this.mapper.beginTurn(turnId);
      for (const event of this.notices.take(this.mapper.rootThreadId, turnId)) {
        this.events.push(event);
      }
    }
    this.mapper.handle(n);
    if (n.method === "turn/started" && n.params.threadId === this.mapper.codexThreadId) {
      this.rootTurns.note();
    }
  }

  private onExit(code: number | null, stderr: string, exited?: CodexRpc): void {
    if (this.closed || (exited && this.retired.has(exited))) return;
    this.broker.cancelAll();
    // Sub-agents ran in the same process: their turns end with it.
    this.mapper.endAll({
      type: "failed",
      code: "provider_exited",
      // The next message starts app-server again and resumes the thread.
      kind: "transient",
      message: `codex app-server exited (code ${code ?? "unknown"})`,
      ...(stderr ? { detail: tailOf(stderr, 2000) } : {}),
    });
    this.turnPending = false;
    this.parking.afterExit(exited, this.mapper.codexThreadId);
  }
}
