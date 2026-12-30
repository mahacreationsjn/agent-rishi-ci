import { randomUUID } from "node:crypto";
import type {
  AgentEvent,
  AutonomyLevel,
  RuntimeResponse,
  SessionOptions,
  ToolKindRule,
  UserInput,
} from "@agent-rishi/contracts";
import { type ProviderSession, ProviderSessionError, type SessionConfigChange } from "../adapter";
import { ApprovalBroker } from "../approvals";
import { AsyncQueue } from "../async-queue";
import { AnsweredModels } from "../util/answered-models";
import { errorMessage, tailOf } from "../util/text";
import { type ApprovalDeps, handleForm, handlePermission } from "./approvals";
import { seg } from "./client";
import { OpenCodeCommands } from "./commands";
import { mcpName, sessionPermissions, toPromptBody } from "./config";
import { type ConnectionProxy, startConnectionProxy } from "./connection-proxy";
import { dispatchInput, routeInput } from "./dispatch";
import { SessionNotices, userMessageEvent } from "./items";
import { OpenCodeEventMapper } from "./mapper";
import { type OpenCodePolicy, openCodePolicy } from "./policy";
import { type Preparing, stopped } from "./preparing";
import type { OcEvent } from "./protocol";
import type { OpenCodeServer } from "./server";
import type { OpenCodeSessionConfig } from "./session-config";
import { mcpServerNames, OpenCodeModelChoice, openOrResume } from "./session-open";
import { projectSettings, SessionRules, startSessionServer } from "./session-server";

/**
 * An OpenCode session (§7.2): one private `opencode serve` per Agent Rishi session, and one
 * OpenCode session in it, created in the session's working directory. OpenCode keeps the
 * conversation in its own database, so after a crash or restart the next `send()` starts a
 * new server and continues the same OpenCode session (the resume token).
 */
export class OpenCodeSession implements ProviderSession {
  readonly events = new AsyncQueue<AgentEvent>();
  private readonly mapper: OpenCodeEventMapper;
  private readonly broker: ApprovalBroker;
  private readonly policy: OpenCodePolicy;
  /** The `/` commands and skills OpenCode lists for the worktree, and how input is routed. */
  private readonly commands: OpenCodeCommands;
  private server: OpenCodeServer | undefined;
  /** The owner's tool kinds (§7), for the OpenCode session's own rules. */
  private toolKinds: readonly ToolKindRule[];
  /** Adds a connection's key to OpenCode's API requests (`startConnectionProxy`). */
  private proxy: ConnectionProxy | undefined;
  /** Only the proxy knows: OpenCode repeats the name it was given, whatever answered. */
  private readonly answers = new AnsweredModels("answer");
  private starting: Promise<OpenCodeServer> | undefined;
  private stream: AbortController | undefined;
  private closed = false;
  private turnPending = false;
  /** The message or compaction OpenCode doesn't have yet. */
  private preparing: Preparing | undefined;
  /** The model and effort, and a change queued for the next turn. */
  private readonly models: OpenCodeModelChoice;
  /** Worktree and MCP server names for labelling tool calls; names grow once `/api/mcp` answers. */
  private readonly toolCtx: { cwd: string; mcpServers: string[] };
  /** Instructions that could not be set on the session go in front of the next prompt. */
  private inlineInstructions: string | undefined;
  private readonly notices = new SessionNotices();
  private readonly sentRules = new SessionRules(
    () => this.server?.client,
    () => this.rules(),
  );
  /** The prompt being sent: recorded as the user message of its turn once the turn starts. */
  private pendingInput: { turnId: string; input: UserInput } | undefined;

  constructor(
    private readonly opts: SessionOptions,
    private readonly config: OpenCodeSessionConfig,
  ) {
    const emit = (event: AgentEvent) => {
      const ended =
        event.type === "turn.completed" ||
        event.type === "turn.failed" ||
        event.type === "turn.interrupted";
      if (ended && event.threadId === this.mapper.rootThreadId) this.turnPending = false;
      this.events.push(this.answers.stamp(event));
      // The turn opens (on OpenCode's execution event or once the prompt is queued, whichever
      // comes first): its user message comes before anything the agent does.
      const pending = this.pendingInput;
      if (event.type === "turn.started" && pending?.turnId === event.turnId) {
        this.pendingInput = undefined;
        this.events.push(userMessageEvent(event.threadId, event.turnId, pending.input));
      }
    };
    this.toolCtx = { cwd: opts.cwd, mcpServers: opts.mcpServers.map((s) => mcpName(s.name)) };
    this.mapper = new OpenCodeEventMapper({
      sessionId: opts.sessionId,
      emit,
      tools: this.toolCtx,
      contextWindow: (model) => config.contextWindow?.(model),
      onChildSession: (id) => void this.sentRules.sendTo(id),
    });
    this.mapper.rootSession = opts.resumeToken;
    this.broker = new ApprovalBroker(emit);
    this.policy = openCodePolicy(opts);
    this.toolKinds = opts.toolKinds ?? [];
    this.models = new OpenCodeModelChoice(opts.model, opts.effort, config.modelEfforts);
    this.commands = new OpenCodeCommands(opts.cwd, (commands) =>
      this.events.push({ type: "session.updated", commands }),
    );
  }

  /** Start the server and open (or resume) the OpenCode session. */
  async start(): Promise<void> {
    this.events.push({ type: "thread.started", thread: { id: this.mapper.rootThreadId } });
    await this.ensureServer();
  }

  resumeToken(): string | undefined {
    return this.mapper.rootSession;
  }

  /** Model/effort for the next turn on; OpenCode switches the session's model. */
  async configure(change: SessionConfigChange): Promise<void> {
    this.models.queue(change);
  }

  /**
   * The owner's tool kinds (§7): Agent Rishi's policy takes them now, and the OpenCode session's
   * own rules are replaced, so a declared tool asks from its next call. Rejects when OpenCode
   * didn't take them, and the runner then doesn't count them as applied.
   */
  async setToolKinds(rules: readonly ToolKindRule[]): Promise<void> {
    this.toolKinds = rules;
    this.policy.setToolKinds(rules);
    await this.sendRules();
  }

  /** Applies from the next permission request, inside a running turn too (`liveAutonomy`). */
  async setAutonomy(level: AutonomyLevel): Promise<void> {
    this.policy.setAutonomy(level);
    await this.sendRules();
  }

  private sendRules(): Promise<void> {
    return this.sentRules.send(
      () => this.mapper.rootSession,
      () => this.mapper.childSessions,
    );
  }

  private rules() {
    return sessionPermissions(this.toolKinds, this.policy.asksEveryTool && this.opts.mcpServers);
  }

  async send(input: UserInput): Promise<void> {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
    if (this.turnPending || this.mapper.currentTurnId) {
      throw new ProviderSessionError("turn_running", "A turn is already running");
    }
    this.turnPending = true;
    const turnId = `turn-${randomUUID()}`;
    const pending: Preparing = { turnId, input, state: "preparing" };
    this.preparing = pending;
    try {
      const server = await this.ensureServer();
      if (stopped(pending)) return;
      await this.applyModelChange(server);
      if (stopped(pending)) return;
      const route = await routeInput(input, this.commands, server.client, this.policy);
      if (stopped(pending)) return;
      pending.state = "sending";
      this.mapper.pendingTurnId = turnId;
      this.pendingInput = { turnId, input };
      const refused = await dispatchInput(input, route, {
        client: server.client,
        path: `/api/session/${seg(this.sessionId())}`,
        opts: this.opts,
        policy: this.policy,
        instructions: () => this.takeInstructions(),
      });
      this.sent(pending);
      this.mapper.beginTurn(turnId);
      if (refused) this.mapper.endTurn(refused);
      else this.flushNotice();
      if (stopped(pending)) await this.interrupt();
    } catch (error) {
      if (pending.state === "ended") return;
      this.sent(pending);
      if (this.mapper.pendingTurnId === turnId) this.mapper.pendingTurnId = undefined;
      if (this.pendingInput?.turnId === turnId) this.pendingInput = undefined;
      if (this.mapper.currentTurnId === turnId) {
        this.mapper.endTurn({ type: "failed", message: errorMessage(error), code: "send_failed" });
      }
      this.turnPending = false;
      throw error;
    }
  }

  /**
   * Compact the session now (`POST /api/session/:id/compact`): OpenCode queues a compaction and
   * runs it as an execution of its own, which opens and ends the turn like a prompt's, with its
   * `session.compaction.*` events as the notices. No user message.
   */
  async compact(): Promise<void> {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
    if (this.turnPending || this.mapper.currentTurnId) {
      throw new ProviderSessionError("turn_running", "A turn is already running");
    }
    this.turnPending = true;
    const turnId = `turn-${randomUUID()}`;
    const pending: Preparing = { turnId, state: "preparing" };
    this.preparing = pending;
    try {
      const server = await this.ensureServer();
      if (stopped(pending)) return;
      pending.state = "sending";
      this.mapper.pendingTurnId = turnId;
      await server.client.post(`/api/session/${seg(this.sessionId())}/compact`, {});
      this.sent(pending);
      this.mapper.beginTurn(turnId);
      this.flushNotice();
      if (stopped(pending)) await this.interrupt();
    } catch (error) {
      if (pending.state === "ended") return;
      this.sent(pending);
      if (this.mapper.pendingTurnId === turnId) this.mapper.pendingTurnId = undefined;
      if (this.mapper.currentTurnId === turnId) {
        this.mapper.endTurn({
          type: "failed",
          message: errorMessage(error),
          code: "compact_failed",
        });
      }
      this.turnPending = false;
      throw error;
    }
  }

  /** Delivered at the next step boundary of the running turn (`delivery: "steer"`). */
  async steer(input: UserInput): Promise<void> {
    const server = this.server;
    const turnId = this.mapper.currentTurnId;
    if (!turnId || !server || server.exited) {
      throw new ProviderSessionError("no_turn", "No turn is running");
    }
    await server.client.post(
      `/api/session/${seg(this.sessionId())}/prompt`,
      toPromptBody(input, "steer"),
    );
    this.events.push(userMessageEvent(this.mapper.rootThreadId, turnId, input));
  }

  async interrupt(): Promise<void> {
    if (this.stopPreparing()) return;
    const turnId = this.mapper.currentTurnId;
    const server = this.server;
    // Between turns, Stop ends the subagents working on in the background.
    const sessions = turnId ? [this.sessionId()] : this.mapper.backgroundSessions;
    if (!sessions.length || !server) return;
    this.broker.cancelAll();
    const stop = (id: string) => server.client.post(`/api/session/${seg(id)}/interrupt`);
    await Promise.allSettled(sessions.map(stop)); // a failure: gone, or already over
    if (!turnId) return;
    setTimeout(() => {
      if (this.mapper.currentTurnId === turnId) this.mapper.endTurn({ type: "interrupted" });
    }, this.config.interruptTimeoutMs ?? 10_000).unref();
  }

  async respond(requestId: string, response: RuntimeResponse): Promise<void> {
    this.broker.respond(requestId, response);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.broker.cancelAll();
    this.mapper.stop({ type: "interrupted" });
    this.events.close();
    this.stream?.abort();
    await this.server?.close();
    await this.proxy?.close();
  }

  // ---------------------------------------------------------------- internals

  private sent(pending: Preparing): void {
    if (this.preparing === pending) this.preparing = undefined;
  }

  /**
   * Stop pressed before OpenCode has the message. While it is being prepared, the turn ends now,
   * with the user's message, and nothing is sent; once it is on its way, it is stopped as soon as
   * OpenCode has answered.
   */
  private stopPreparing(): boolean {
    const pending = this.preparing;
    if (!pending || this.closed || this.mapper.currentTurnId) return false;
    if (pending.state === "sending") {
      pending.state = "stop";
      return true;
    }
    this.preparing = undefined;
    pending.state = "ended";
    if (pending.input) this.pendingInput = { turnId: pending.turnId, input: pending.input };
    this.mapper.beginTurn(pending.turnId);
    this.mapper.endTurn({ type: "interrupted" });
    return true;
  }

  private sessionId(): string {
    const id = this.mapper.rootSession;
    if (!id) throw new ProviderSessionError("not_started", "OpenCode session is not started");
    return id;
  }

  private ensureServer(): Promise<OpenCodeServer> {
    if (this.server && !this.server.exited) return Promise.resolve(this.server);
    this.starting ??= this.boot().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async boot(): Promise<OpenCodeServer> {
    const projectConfig = projectSettings(this.opts, this.notices);
    // A connection's key stays in this process: OpenCode reaches the API through a loopback
    // proxy that adds it, so nothing OpenCode starts can inherit it.
    const conn = this.opts.apiConnection;
    if (conn?.key && !this.proxy) {
      const note = (model: string | null) => this.answers.note(model);
      this.proxy = await startConnectionProxy(conn.baseUrl, conn.key, fetch, "authorization", note);
    }
    if (this.closed) {
      await this.proxy?.close();
      throw new ProviderSessionError("closed", "Session is closed");
    }
    const server = await startSessionServer(this.config, this.opts, {
      proxyUrl: this.proxy?.url,
      projectConfig,
    });
    try {
      if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
      this.server = server;
      server.onExit((code, stderr) => this.onExit(server, code, stderr));
      this.stream?.abort();
      const stream = new AbortController();
      this.stream = stream;
      await server.client.subscribe(
        (event) => this.onEvent(event),
        stream.signal,
        () => {
          // The event stream ended while the server runs: without events nothing can be
          // followed, so stop the server; the next send starts a new one and resumes.
          if (!this.closed && this.server === server) void server.close();
        },
      );
      await this.openSession(server);
      void this.loadMcpNames(server);
      void this.commands.refresh(server.client);
      return server;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  /**
   * Resume the OpenCode session when there is one, else create it (`session-open.ts`). Agent Rishi's
   * role prompt is a session instruction, else it goes in front of the first prompt.
   */
  private async openSession(server: OpenCodeServer): Promise<void> {
    const opened = await openOrResume({
      client: server.client,
      resumeId: this.mapper.rootSession,
      directory: this.opts.cwd,
      models: this.models,
      systemPrompt: this.opts.systemPrompt,
      permissions: this.rules(),
      adopt: (id) => {
        this.mapper.rootSession = id;
      },
    });
    if (opened.notice) this.notices.add("resume_failed", opened.notice);
    if (opened.inlineInstructions) this.inlineInstructions = opened.inlineInstructions;
    this.mapper.currentModel = opened.model;
    this.events.push({
      type: "session.updated",
      resumeToken: opened.id,
      ...(opened.model ? { model: opened.model } : {}),
    });
  }

  /** The instructions the session didn't take, for the next prompt only. */
  private takeInstructions(): string | undefined {
    const text = this.inlineInstructions;
    this.inlineInstructions = undefined;
    return text;
  }

  /** Apply a `configure()` change: the session switches model (and variant) for good. */
  private async applyModelChange(server: OpenCodeServer): Promise<void> {
    const ref = await this.models.takeChange(server.client);
    if (!ref) return;
    await server.client.post(`/api/session/${seg(this.sessionId())}/model`, { model: ref });
  }

  /** MCP servers the session can see, so their tools render as MCP calls. */
  private async loadMcpNames(server: OpenCodeServer): Promise<void> {
    const names = await mcpServerNames(server.client);
    this.toolCtx.mcpServers = [...new Set([...this.toolCtx.mcpServers, ...names.map(mcpName)])];
  }

  private deps(): ApprovalDeps {
    return {
      client: () => this.server?.client,
      broker: this.broker,
      policy: this.policy,
      mapper: this.mapper,
      cwd: this.opts.cwd,
    };
  }

  private onEvent(event: OcEvent): void {
    if (event.type === "shell.created") this.policy.ranIn(event.data.info.shell);
    if (event.type === "permission.asked") {
      void handlePermission(event.data, this.deps());
      return;
    }
    if (event.type === "form.created") {
      void handleForm(event.data.form, this.deps()).catch(() => undefined);
      return;
    }
    if (event.type === "command.updated" || event.type === "skill.updated") {
      if (this.server) this.commands.updated(this.server.client);
      return;
    }
    this.mapper.handle(event);
  }

  private flushNotice(): void {
    const turnId = this.mapper.currentTurnId;
    if (!turnId) return;
    for (const event of this.notices.take(this.mapper.rootThreadId, turnId))
      this.events.push(event);
  }

  private onExit(server: OpenCodeServer, code: number | null, stderr: string): void {
    if (this.closed || server !== this.server) return;
    this.stream?.abort();
    this.broker.cancelAll();
    this.mapper.stop({
      type: "failed",
      code: "provider_exited",
      // The next message starts a new server and resumes the session.
      kind: "transient",
      message: `opencode serve exited (code ${code ?? "unknown"})`,
      ...(stderr ? { detail: tailOf(stderr, 2000) } : {}),
    });
    this.turnPending = false;
  }
}
