import { randomUUID } from "node:crypto";
import {
  AGENT_ALLOW_LIST_NOTICE,
  type AgentEvent,
  type AutonomyLevel,
  type ReasoningEffort,
  type RuntimeResponse,
  type SessionOptions,
  type ToolKindRule,
  type UserInput,
} from "@agent-rishi/contracts";
import { type ProviderSession, ProviderSessionError, type SessionConfigChange } from "../adapter";
import { ApprovalBroker } from "../approvals";
import { AsyncQueue } from "../async-queue";
import { knownShell } from "../policy/known-shell";
import { explicitModel } from "../util/model";
import { undeliveredNotice } from "../util/text";
import { answerPermission } from "./approvals";
import { acpMcpServers, agentCan, modelsOf, skippedNotice } from "./config";
import { exitedOutcome, failedPrompt, stopNotice, stopOutcome } from "./errors";
import { type AcpExtensionHost, type AcpSessionConfig, extensionHost } from "./extensions";
import { AcpEventMapper } from "./mapper";
import { PendingNotices } from "./notices";
import { type AcpPolicy, policyFor, trustedServers } from "./policy";
import { startAgent } from "./process";
import { MAX_REFUSAL_FOLLOW_UPS, promptBlocks, refusalFollowUp, withInstructions } from "./prompt";
import type {
  AcpConfigOption,
  AcpIncoming,
  AcpInitializeResult,
  AcpPermissionRequest,
  AcpPromptResult,
  AcpSessionNotification,
  AcpSessionSetup,
} from "./protocol";
import { type AcpRpc, AcpRpcError, METHOD_NOT_FOUND } from "./rpc";
import { agentStartOptions, assertServerNamesFree, sessionIdOf, switchMode } from "./session-start";
import { currentMode, openOrLoad, setModel, setOption } from "./setup";
import { AcpPromptChain, type StartingSend } from "./steering";
import { AcpSubagents } from "./subagents";

/**
 * A session on an ACP agent (§7.2): one agent process per Agent Rishi session, since every session
 * has its own MCP servers and role-scoped token. A new session runs `session/new` in the
 * worktree; a resumed one `session/load`s the agent's own session (the resume token) and drops
 * its replayed history. When the agent exits, the next `send()` starts it again and resumes.
 * Subagents the agent runs as child sessions are child threads (`AcpSubagents`): updates and
 * requests are routed by the ACP session id they carry.
 */
export class AcpSession implements ProviderSession {
  readonly events = new AsyncQueue<AgentEvent>();
  private readonly mapper: AcpEventMapper;
  private readonly subagents: AcpSubagents;
  private readonly broker: ApprovalBroker;
  private readonly policy: AcpPolicy;
  private readonly mcpServers: string[];
  private readonly trusted: string[];
  private rpc: AcpRpc | undefined;
  private starting: Promise<AcpRpc> | undefined;
  private info: AcpInitializeResult = {};
  private acpSession: string | undefined;
  private setup: AcpSessionSetup = {};
  private closed = false;
  private turnPending = false;
  /** A `send()` still starting the agent (or switching its model): no turn or prompt yet. */
  private startingSend: StartingSend | undefined;
  private interrupted = false;
  /** Sent as the next prompt of the running turn once its prompt ends (`continueWith`). */
  private followUp: string | undefined;
  /** Why the running prompt's last call was refused, until the agent says something after it. */
  private refusal: string | undefined;
  /** Prompts sent after a refusal in this turn (`MAX_REFUSAL_FOLLOW_UPS`). */
  private refusalFollowUps = 0;
  /** The running turn's prompts: its first, steers, follow-ups (`./steering`). */
  private readonly prompts: AcpPromptChain;
  /** The agent's requests still waiting for Agent Rishi's answer. */
  private requestsOpen = 0;
  private model: string | undefined;
  private nextModel: string | null | undefined;
  /** The effort the session runs at; a `configure` change waits for the next turn. */
  private effort: ReasoningEffort | undefined;
  private nextEffort: ReasoningEffort | null | undefined;
  private instructions: string | undefined;
  private mode: string | undefined;
  private modeReports = 0; // How often the agent itself said its mode.
  private planning: boolean;
  /** Warnings for the next turn's transcript (a notice needs a turn to sit in). */
  private readonly notices = new PendingNotices();
  /** The last allow-list warning shown, so a restart repeats it only when it changed. */
  private allowListShown: string | undefined;
  /** Mode changes, one after the other (`applyMode`). */
  private modeChanges: Promise<void> = Promise.resolve();

  constructor(
    private readonly opts: SessionOptions,
    private readonly config: AcpSessionConfig,
  ) {
    const emit = (event: AgentEvent) => {
      if (
        (event.type === "turn.completed" ||
          event.type === "turn.failed" ||
          event.type === "turn.interrupted") &&
        event.threadId === this.mapper.threadId
      ) {
        this.turnPending = false;
      }
      this.events.push(event);
    };
    this.mcpServers = opts.mcpServers.map((s) => s.name);
    this.trusted = trustedServers(opts);
    const tools = { cwd: opts.cwd, mcpServers: this.mcpServers };
    const inline = config.spec.inlineSubagents;
    const ext = config.spec.extensions;
    this.subagents = new AcpSubagents({
      sessionId: opts.sessionId,
      emit,
      tools,
      ...(inline ? { inline } : {}),
      ...(ext?.toolCall ? { describeTool: (call) => ext.toolCall?.(call) } : {}),
    });
    this.mapper = new AcpEventMapper({
      sessionId: opts.sessionId,
      emit,
      tools,
      onMode: (mode) => this.onAgentMode(mode),
      onConfigOptions: (options) => this.onConfigOptions(options),
      beforeEnd: (ok) => this.subagents.endAll(ok),
      onToolDone: (state) => this.subagents.toolDone(this.mapper, state),
      ...(ext?.toolCall ? { describeTool: (call) => ext.toolCall?.(call) } : {}),
      ...(config.spec.inputExcludesCache ? { inputExcludesCache: true } : {}),
    });
    this.broker = new ApprovalBroker(emit);
    this.policy = policyFor(
      opts,
      config.spec.shell?.() ?? knownShell({ ...process.env, ...opts.env }),
    );
    this.planning = opts.planMode && !!config.spec.modes.plan;
    this.policy.planning = this.planning;
    this.model = explicitModel(opts.model);
    this.effort = opts.effort;
    this.acpSession = opts.resumeToken;
    const waitRefusal = config.spec.steering?.waitRefusal;
    this.prompts = new AcpPromptChain({
      send: (prompt) => {
        const rpc = this.rpc;
        if (!rpc) return Promise.reject(new ProviderSessionError("closed", "Agent is not running"));
        return rpc.request<AcpPromptResult>("session/prompt", {
          sessionId: this.acpSession,
          prompt,
        });
      },
      canSend: () => this.requestsOpen === 0,
      ...(waitRefusal ? { waitRefusal } : {}),
    });
  }

  /** Start the agent and open (or resume) its session. */
  async start(): Promise<void> {
    this.events.push({ type: "thread.started", thread: { id: this.mapper.threadId } });
    await this.ensureAgent();
  }

  resumeToken(): string | undefined {
    return this.acpSession;
  }

  async configure(change: SessionConfigChange): Promise<void> {
    if (change.model !== undefined) this.nextModel = change.model;
    if (change.effort !== undefined) this.nextEffort = change.effort;
  }

  /** Applies from the next permission request; read-only also switches to the read-only mode. */
  setToolKinds(rules: readonly ToolKindRule[]): void {
    this.policy.setToolKinds(rules);
  }

  async setAutonomy(level: AutonomyLevel): Promise<void> {
    this.policy.setAutonomy(level);
    if (!this.planning) await this.applyMode();
  }

  async setPlanMode(on: boolean): Promise<void> {
    if (!this.config.spec.modes.plan) {
      throw new ProviderSessionError("unsupported", `${this.config.spec.label} has no plan mode`);
    }
    this.planning = on;
    this.policy.planning = on;
    await this.applyMode();
  }

  async send(input: UserInput): Promise<void> {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
    if (this.turnPending || this.mapper.currentTurnId) {
      throw new ProviderSessionError("turn_running", "A turn is already running");
    }
    this.turnPending = true;
    const pending: StartingSend = { turnId: `turn-${randomUUID()}`, input, stopped: false };
    this.startingSend = pending;
    let prompt: ReturnType<typeof promptBlocks> | undefined;
    let rpc: AcpRpc;
    try {
      rpc = await this.ensureAgent();
      if (!pending.stopped) {
        await this.applyModelChange(rpc);
        await this.applyEffortChange(rpc);
        prompt = promptBlocks(
          withInstructions(input, this.instructions),
          agentCan(this.info, "images"),
        );
      }
    } catch (error) {
      // Stopped while starting: the turn already ended as interrupted, so the failure is moot.
      if (pending.stopped) return;
      if (this.startingSend === pending) this.startingSend = undefined;
      this.turnPending = false;
      throw error;
    }
    if (pending.stopped || !prompt) return;
    if (this.startingSend === pending) this.startingSend = undefined;
    this.instructions = undefined;
    this.interrupted = false;
    this.followUp = undefined;
    this.refusal = undefined;
    this.refusalFollowUps = 0;
    this.mapper.beginTurn(pending.turnId);
    this.mapper.userMessage(input);
    this.flushNotice();
    void this.runPrompt(pending.turnId, prompt);
  }

  /**
   * Steering, on agents that take a prompt sent during a running one (`spec.steering`): the
   * message shows now and joins the running turn; while the agent waits for an answer (an
   * approval, a question) it is held, and goes once that is answered (`./steering`).
   */
  async steer(input: UserInput): Promise<void> {
    const { label, steering } = this.config.spec;
    if (!steering) {
      throw new ProviderSessionError("unsupported", `${label} cannot steer a running turn`);
    }
    if (!this.mapper.currentTurnId || this.interrupted || !this.rpc) {
      throw new ProviderSessionError("no_turn", "No turn is running");
    }
    this.mapper.userMessage(input);
    this.prompts.steer(promptBlocks(input, agentCan(this.info, "images")));
  }

  /**
   * `session/cancel`; the prompt then ends as cancelled. Waiting requests are cancelled. A turn
   * still starting the agent ends at once, and its prompt is never sent.
   */
  async interrupt(): Promise<void> {
    const turnId = this.mapper.currentTurnId;
    if (!turnId) {
      this.stopStartingSend();
      return;
    }
    this.interrupted = true;
    this.followUp = undefined;
    this.noteDropped(this.prompts.dropHeld());
    this.broker.cancelAll();
    if (this.acpSession) this.rpc?.notify("session/cancel", { sessionId: this.acpSession });
    setTimeout(() => {
      if (this.mapper.currentTurnId !== turnId) return;
      // Cards opened after Stop: nothing waits for their answer any more.
      this.broker.cancelAll();
      this.mapper.endTurn({ type: "interrupted" });
    }, this.config.interruptTimeoutMs ?? 10_000).unref();
  }

  async respond(requestId: string, response: RuntimeResponse): Promise<void> {
    this.broker.respond(requestId, response);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.broker.cancelAll();
    this.mapper.endTurn({ type: "interrupted" });
    this.events.close();
    await this.rpc?.close();
  }

  // ---------------------------------------------------------------- internals

  /**
   * Stop pressed while `send()` still starts the agent: the turn ends now as interrupted (with
   * the user's message, so the transcript shows what was stopped) and its prompt is never sent.
   * The agent keeps starting, for the next message.
   */
  private stopStartingSend(): void {
    const pending = this.startingSend;
    if (!pending || this.closed) return;
    this.startingSend = undefined;
    pending.stopped = true;
    this.mapper.beginTurn(pending.turnId);
    this.mapper.userMessage(pending.input);
    this.flushNotice();
    this.mapper.endTurn({ type: "interrupted" });
  }

  /**
   * Run the turn's prompt and the prompts that join it (steers, `./steering`), then any steers
   * still held and any follow-up an extension asked for (`continueWith`, e.g. "carry out the
   * approved plan") as further prompts of the same turn, while each ends normally. The turn's
   * usage adds up every prompt's.
   */
  private async runPrompt(turnId: string, prompt: unknown): Promise<void> {
    const prompts = this.prompts;
    prompts.begin(prompt);
    try {
      let result: AcpPromptResult | undefined;
      for (;;) {
        result = await prompts.settle();
        if (this.mapper.currentTurnId !== turnId) return;
        if (this.interrupted || result?.stopReason !== "end_turn") break;
        if (prompts.holding && prompts.flush()) continue;
        const follow = this.followUp ?? this.afterRefusal();
        this.followUp = undefined;
        this.refusal = undefined;
        if (!follow) break;
        prompts.push([{ type: "text", text: follow }]);
      }
      this.mapper.promptUsage(prompts.usage());
      const outcome = stopOutcome(result?.stopReason, this.config.spec.label);
      const limit = stopNotice(result?.stopReason, this.config.spec.label);
      if (limit) this.mapper.notice("warning", limit, String(result?.stopReason));
      this.mapper.endTurn(
        this.interrupted && outcome.type === "completed" ? { type: "interrupted" } : outcome,
      );
    } catch (error) {
      if (this.mapper.currentTurnId !== turnId) return;
      this.mapper.endTurn(
        this.interrupted ? { type: "interrupted" } : failedPrompt(error, this.config.spec.label),
      );
    }
  }

  /** What to tell an agent that ended its prompt on a refusal (`endsOnRefusal`), if it did. */
  private afterRefusal(): string | undefined {
    if (!this.refusal || this.refusalFollowUps >= MAX_REFUSAL_FOLLOW_UPS) return undefined;
    this.refusalFollowUps++;
    return refusalFollowUp(this.refusal);
  }

  /** Say in the transcript when a Stop dropped steers the agent never got. */
  private noteDropped(count: number): void {
    if (count === 0) return;
    this.mapper.notice("info", undeliveredNotice(count), "queued_messages_cancelled");
  }

  private ensureAgent(): Promise<AcpRpc> {
    if (this.rpc && !this.rpc.isClosed) return Promise.resolve(this.rpc);
    this.starting ??= this.boot().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  /**
   * What the agent reads in the worktree when it starts, checked each time: it may have changed
   * since (`docs/security.md`). Refused when a server there takes Agent Rishi's own name.
   */
  private checkWorktree(): void {
    const { spec } = this.config;
    const notice = spec.allowListNotice?.(this.opts.cwd);
    if (notice !== this.allowListShown) this.notices.add(notice, AGENT_ALLOW_LIST_NOTICE);
    this.allowListShown = notice;
    assertServerNamesFree(spec, this.opts.cwd, this.trusted);
  }

  private async boot(): Promise<AcpRpc> {
    this.checkWorktree();
    // Set once the handshake is done: an exit during it rejects `startAgent` instead.
    let started: AcpRpc | undefined;
    const startOptions = agentStartOptions(this.config, this.opts);
    const { rpc, info } = await startAgent(
      this.config.executable,
      {
        onNotification: (m) => this.onNotification(m),
        onRequest: (m) => this.onRequest(m),
        onExit: (code, stderr) => {
          if (started) this.onExit(started, code, stderr);
        },
      },
      startOptions,
    );
    started = rpc;
    try {
      if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
      this.rpc = rpc;
      this.info = info;
      await this.openSession(rpc);
      return rpc;
    } catch (error) {
      this.rpc = undefined;
      await rpc.close();
      throw error;
    }
  }

  /** `session/load` the resume token when the agent can; else (or when that fails) a new one. */
  private async openSession(rpc: AcpRpc): Promise<void> {
    const { label } = this.config.spec;
    const { servers, skipped } = acpMcpServers(
      this.opts.mcpServers,
      agentCan(this.info, "http"),
      (name) => this.config.spec.extensions?.mcpName?.(name) ?? name,
    );
    this.notices.add(skippedNotice(label, skipped));
    // `session/load` replays the history first, mode and config updates included: none of it
    // is news, and a replayed mode change must not end plan mode.
    this.mapper.replaying = true;
    const opened = await openOrLoad(rpc, {
      cwd: this.opts.cwd,
      mcpServers: servers,
      ...(this.acpSession ? { resumeId: this.acpSession } : {}),
      canLoad: agentCan(this.info, "load"),
      label,
    }).finally(() => {
      this.mapper.replaying = false;
    });
    this.notices.add(opened.notice);
    this.acpSession = opened.sessionId;
    if (!opened.resumed) this.instructions = this.opts.systemPrompt?.trim() || undefined;
    this.setup = opened.setup;
    this.mode = currentMode(opened.setup);
    this.config.onSetup?.(opened.setup, this.info);
    await this.applyMode().catch((error) => this.notices.add((error as Error).message));
    if (this.model) {
      const setup = this.setup;
      this.setup = await setModel(rpc, opened.sessionId, setup, this.model).catch(() => setup);
    }
    // After the model: switching models can reset the agent's effort option.
    await this.applyEffort(rpc, opened.sessionId).catch(() => undefined);
    const model = this.model ?? modelsOf(opened.setup)?.current;
    this.events.push({
      type: "session.updated",
      resumeToken: opened.sessionId,
      ...(model ? { model } : {}),
    });
  }

  /**
   * Put the agent in the mode the session needs: planning, read-only, or full tools. One change at
   * a time, each to what is wanted by then: two quick level changes must not cross. Throws when
   * the agent didn't take a mode that holds it back, since what its own allow-list lists never
   * reaches Agent Rishi's policy.
   */
  private applyMode(): Promise<void> {
    const change = this.modeChanges.then(() => this.changeMode());
    this.modeChanges = change.catch(() => undefined);
    return change;
  }

  private async changeMode(): Promise<void> {
    const { modes } = this.config.spec;
    const plan = this.planning && modes.plan ? modes.plan : undefined;
    const readOnly = this.policy.isReadOnly && modes.readOnly ? modes.readOnly : undefined;
    const want = plan ?? readOnly ?? modes.agent;
    const rpc = this.rpc;
    if (!rpc || !this.acpSession || want === this.mode) return;
    const reports = this.modeReports;
    const next = await switchMode(rpc, this.acpSession, this.setup, want, this.config.spec);
    if (!next) return;
    this.setup = next;
    // What the agent said since is newer: it may have left the mode again.
    if (reports === this.modeReports) this.mode = want;
  }

  private async applyModelChange(rpc: AcpRpc): Promise<void> {
    const next = this.nextModel;
    if (next === undefined || !this.acpSession) return;
    this.nextModel = undefined;
    const model = explicitModel(next);
    if (!model || model === this.model) return;
    this.setup = await setModel(rpc, this.acpSession, this.setup, model);
    this.model = model;
    await this.applyEffort(rpc, this.acpSession).catch(() => undefined);
    this.events.push({ type: "session.updated", model });
  }

  /** Set the spec's effort option to the session's effort, when both are known. */
  private async applyEffort(rpc: AcpRpc, sessionId: string): Promise<void> {
    const spec = this.config.spec.effort;
    const value = spec && this.effort ? spec.values[this.effort] : undefined;
    if (!spec || !value) return;
    this.setup = (await setOption(rpc, sessionId, this.setup, spec.option, value)) ?? this.setup;
  }

  /** A `configure` effort change, from this turn on (`null` keeps the agent's current one). */
  private async applyEffortChange(rpc: AcpRpc): Promise<void> {
    const next = this.nextEffort;
    if (next === undefined || !this.acpSession) return;
    this.nextEffort = undefined;
    if (next === null || next === this.effort) return;
    this.effort = next;
    await this.applyEffort(rpc, this.acpSession);
  }

  /**
   * Only the user ends planning, and lifts a read-only level: an agent that leaves the mode for it
   * by itself is put back, and stopped when it doesn't take it.
   */
  private onAgentMode(mode: string): void {
    this.mode = mode;
    this.modeReports++;
    const { modes } = this.config.spec;
    if (!(this.planning && modes.plan) && !(this.policy.isReadOnly && modes.readOnly)) return;
    void this.applyMode().catch((error: unknown) => {
      this.notices.add(error instanceof Error ? error.message : String(error));
      void this.interrupt();
    });
  }

  private onConfigOptions(options: AcpConfigOption[]): void {
    this.setup = { ...this.setup, configOptions: options };
    const mode = currentMode({ configOptions: options });
    if (mode && mode !== this.mode) this.onAgentMode(mode);
    this.config.onSetup?.(this.setup, this.info);
  }

  /**
   * The host for an extension call from the ACP session `acpSessionId` (the root or a child);
   * `mapper` when the call belongs to a subagent inside the session (`requestMapper`).
   */
  private host(acpSessionId: string | undefined, mapper?: AcpEventMapper): AcpExtensionHost {
    return extensionHost({
      cwd: this.opts.cwd,
      agentSession: this.acpSession,
      mcpServers: this.mcpServers,
      broker: this.broker,
      mapper: mapper ?? this.mapperOf(acpSessionId) ?? this.mapper,
      subagents: this.subagents,
      childSessions: () => agentCan(this.info, "subagents"),
      planning: () => this.planning,
      readOnly: () => this.policy.isReadOnly,
      exitPlanMode: () => this.exitPlanMode(),
      continueWith: (text) => {
        if (this.mapper.currentTurnId && !this.interrupted) this.followUp = text;
      },
    });
  }

  /** The mapper for an ACP session id: the root session's, a child's, or none (unknown). */
  private mapperOf(acpSessionId: string | undefined): AcpEventMapper | undefined {
    if (!acpSessionId || acpSessionId === this.acpSession) return this.mapper;
    return this.subagents.mapperFor(acpSessionId);
  }

  /** The user approved the plan: leave plan mode for the session's level, and say so. */
  private async exitPlanMode(): Promise<void> {
    if (this.endPlanning()) await this.applyMode().catch(() => undefined);
  }

  private endPlanning(): boolean {
    const was = this.planning;
    this.planning = this.policy.planning = false;
    if (was) this.events.push({ type: "session.updated", planMode: false });
    return was;
  }

  /**
   * Updates go to the mapper of the session they name: the root session's, or a subagent's
   * child session's. Updates of sessions Agent Rishi doesn't know are dropped.
   */
  private onNotification(message: AcpIncoming): void {
    if (message.method === "session/update") {
      const params = message.params as AcpSessionNotification | undefined;
      const mapper = params?.sessionId ? this.mapperOf(params.sessionId) : undefined;
      if (!params?.update || !mapper) return;
      if (mapper === this.mapper && params.update.sessionUpdate === "agent_message_chunk") {
        this.refusal = undefined;
      }
      if (!this.subagents.handle(params.update, mapper)) mapper.handle(params.update);
      return;
    }
    const host = this.host(sessionIdOf(message.params));
    this.config.spec.extensions?.notification?.(message.method, message.params, host);
  }

  /**
   * Counted while they wait for an answer: the agent takes no steer meanwhile, so held steers
   * go once the answer is out (after this request's response is written).
   */
  private async onRequest(message: AcpIncoming): Promise<unknown> {
    this.requestsOpen++;
    try {
      return await this.answerRequest(message);
    } finally {
      this.requestsOpen--;
      setImmediate(() => {
        if (this.mapper.currentTurnId && !this.interrupted) this.prompts.flush();
      });
    }
  }

  /**
   * The thread a request belongs to: its child session's, an inline subagent's (by the tool
   * call it names), else the root's.
   */
  private requestMapper(params: unknown): AcpEventMapper {
    const mapper = this.mapperOf(sessionIdOf(params)) ?? this.mapper;
    const p = params as { toolCallId?: unknown; toolCall?: { toolCallId?: unknown } } | undefined;
    const call = p?.toolCall?.toolCallId ?? p?.toolCallId;
    return (
      (typeof call === "string" ? this.subagents.inlineMapperFor(call, mapper) : undefined) ??
      mapper
    );
  }

  /** Requests from a subagent (permissions, vendor requests) go to its thread. */
  private async answerRequest(message: AcpIncoming): Promise<unknown> {
    const mapper = this.requestMapper(message.params);
    if (message.method === "session/request_permission") {
      // Stopped: nothing the agent still asks for runs.
      if (this.interrupted || this.closed) return { outcome: { outcome: "cancelled" } };
      const req = message.params as AcpPermissionRequest;
      const ext = this.config.spec.extensions;
      return answerPermission(req, {
        broker: this.broker,
        policy: this.policy,
        mapper,
        cwd: this.opts.cwd,
        mcpServers: this.mcpServers,
        trustedServers: this.trusted,
        planApproved: () => this.endPlanning(),
        ...(this.config.spec.endsOnRefusal && mapper === this.mapper
          ? {
              refused: (reason: string) => {
                this.refusal = reason;
              },
            }
          : {}),
        ...(ext?.permission
          ? { own: (call) => ext.permission?.(req, call, this.host(sessionIdOf(req), mapper)) }
          : {}),
      });
    }
    const handled = this.config.spec.extensions?.request?.(
      message.method,
      message.params,
      this.host(sessionIdOf(message.params), mapper),
    );
    if (handled) return handled;
    throw new AcpRpcError(METHOD_NOT_FOUND, `Agent Rishi does not support ${message.method}`);
  }

  private flushNotice(): void {
    this.notices.show((message, code) => this.mapper.notice("warning", message, code));
  }

  private onExit(rpc: AcpRpc, code: number | null, stderr: string): void {
    if (this.closed || rpc !== this.rpc) return;
    this.rpc = undefined;
    this.broker.cancelAll();
    this.mapper.endTurn(exitedOutcome(this.config.spec.label, code, stderr));
    this.turnPending = false;
  }
}
