import type { AgentEvent, Item } from "@agent-rishi/contracts";
import { shorten } from "../util/text";
import { modelId } from "./config";
import { failure, type TurnOutcome } from "./errors";
import {
  contentText,
  diffsOf,
  subagentSummary,
  type ToolMapContext,
  type ToolState,
  toolCallItem,
} from "./items";
import { Compactions, streamedText, toolKey } from "./mapper-state";
import type { OcEvent, OcEventOf } from "./protocol";
import { type CallUse, SessionTotals } from "./session-totals";
import { OpenCodeSubagents, type ThreadCtx } from "./subagents";
import { OpenCodeTodos } from "./todos";
import { TurnUsage, type UsageAccount } from "./usage";

export type { ThreadCtx };

export interface MapperOptions {
  sessionId: string;
  emit: (event: AgentEvent) => void;
  tools: ToolMapContext;
  /** Context window of a model (Agent Rishi id), for usage. */
  contextWindow?: (model: string | undefined) => number | undefined;
  /** A subagent's session appeared, or a call took one up again. */
  onChildSession?: (session: string) => void;
}

/**
 * Translates OpenCode's v2 events for one session (and its subagent sessions) into normalized
 * `AgentEvent`s (§7.3). An Agent Rishi turn spans one OpenCode execution of the root session;
 * subagent sessions become child threads of the `subagent` item that started them.
 */
export class OpenCodeEventMapper {
  readonly rootThreadId: string;
  /** The OpenCode session id (also the resume token). */
  rootSession: string | undefined;
  /** Turn id the next execution of the root session opens (set by `send()`). */
  pendingTurnId: string | undefined;
  private turnId: string | undefined;
  private readonly ended = new Set<string>();
  private turnCount = 0;
  private account: UsageAccount | undefined;
  /** The model the session runs (Agent Rishi id), once known. */
  currentModel: string | undefined;
  private readonly open = new Map<string, { ctx: ThreadCtx; item: Item }>();
  private readonly compactions = new Compactions();
  private readonly totals = new SessionTotals();
  private readonly tools = new Map<string, ToolState & { session: string }>();
  private readonly subagents: OpenCodeSubagents;
  private readonly todos: OpenCodeTodos;

  constructor(private readonly opts: MapperOptions) {
    this.rootThreadId = `${opts.sessionId}:thread-root`;
    this.subagents = new OpenCodeSubagents(
      opts.sessionId,
      opts.emit,
      (threadId, ok) => this.closeThread(threadId, ok),
      (session) => opts.onChildSession?.(session),
    );
    this.todos = new OpenCodeTodos(opts.emit);
  }

  get currentTurnId(): string | undefined {
    return this.turnId;
  }

  /** The session OpenCode runs this one in, and what it had used before, if that is known. */
  adopt(session: string, used: CallUse | undefined): void {
    this.rootSession = session;
    if (used?.tokens) this.totals.begin(session, used);
  }

  /** The thread context of an OpenCode session (root or subagent), while a turn runs. */
  ctxFor(session: string): ThreadCtx | undefined {
    if (session === this.rootSession) {
      return this.turnId ? { threadId: this.rootThreadId, turnId: this.turnId } : undefined;
    }
    return this.subagents.ctxFor(session);
  }

  get backgroundSessions(): string[] {
    return this.subagents.backgroundSessions();
  }

  /** The tool call of `session` that a permission request belongs to. */
  tool(callId: string | undefined, session: string): ToolState | undefined {
    return callId ? this.tools.get(toolKey(session, callId)) : undefined;
  }

  /** Every child session seen: subagents working, and those a later call may continue. */
  get childSessions(): string[] {
    return this.subagents.sessions();
  }

  /**
   * Start a turn by id. Idempotent, and a no-op for a turn that already ended. Consumes
   * `pendingTurnId` when it names this turn, so a later execution OpenCode starts on its own
   * (a late steer, a queued prompt) gets a turn of its own instead of this ended one.
   */
  beginTurn(turnId: string): void {
    if (this.pendingTurnId === turnId) this.pendingTurnId = undefined;
    if (this.turnId === turnId || this.ended.has(turnId)) return;
    if (this.turnId) this.endTurn({ type: "interrupted" });
    this.turnId = turnId;
    this.turnCount += 1;
    this.account = { turnId, usage: new TurnUsage(this.opts.contextWindow?.(this.currentModel)) };
    this.opts.emit({ type: "turn.started", threadId: this.rootThreadId, turnId });
  }

  handle(event: OcEvent): void {
    switch (event.type) {
      case "session.created":
        if (event.data.parentID) {
          this.totals.begin(event.data.sessionID);
          this.subagents.onSessionCreated(event.data.sessionID, event.data.parentID);
        }
        return;
      case "session.execution.started":
        if (event.data.sessionID === this.rootSession) this.onExecutionStarted();
        else this.subagents.executionStarted(event.data.sessionID);
        return;
      case "session.execution.succeeded":
        this.onExecutionEnded(event.data.sessionID, { type: "completed" });
        return;
      case "session.execution.failed":
        this.onExecutionEnded(event.data.sessionID, failure(event.data.error));
        return;
      case "session.execution.interrupted":
        this.onExecutionEnded(event.data.sessionID, {
          type: "interrupted",
          reason: event.data.reason === "user" ? "user" : "provider",
        });
        return;
      case "session.step.started":
        if (event.data.sessionID === this.rootSession && event.data.model) {
          this.noteModel(modelId(event.data.model));
        }
        return;
      case "session.step.ended":
      case "session.step.failed":
        this.addUsage(event.data.sessionID, "step", event.data);
        return;
      case "session.usage.updated":
        this.addUsage(event.data.sessionID, "total", event.data);
        return;
      // One notice per compaction: its outcome replaces "compacting" (same id).
      case "session.compaction.started":
        this.notice(
          event.data.sessionID,
          "info",
          "Compacting the conversation to free up context…",
          "compacting",
          this.compactions.started(event.data.sessionID, event.data.inputID),
        );
        return;
      case "session.compaction.ended":
        this.addUsage(event.data.sessionID, "compaction", event.data);
        this.notice(
          event.data.sessionID,
          "info",
          "Context compacted",
          "context_compacted",
          this.compactions.ended(event.data.sessionID),
        );
        return;
      case "session.compaction.failed":
        this.addUsage(event.data.sessionID, "compaction", event.data);
        this.notice(
          event.data.sessionID,
          "warning",
          `Context compaction failed: ${event.data.error.message}`,
          "compaction_failed",
          this.compactions.ended(event.data.sessionID),
        );
        return;
      case "session.retry.scheduled":
        this.notice(
          event.data.sessionID,
          "warning",
          `Retrying (attempt ${event.data.attempt}): ${shorten(event.data.error.message, 200)}`,
          "retrying",
        );
        return;
      case "session.model.selected":
        if (event.data.sessionID === this.rootSession) this.noteModel(modelId(event.data.model));
        return;
      case "session.text.started":
      case "session.reasoning.started":
        this.startText(event);
        return;
      case "session.text.delta":
      case "session.reasoning.delta":
        this.deltaText(event);
        return;
      case "session.text.ended":
      case "session.reasoning.ended":
        this.endText(event);
        return;
      case "session.tool.input.started":
        this.onToolInput(event);
        return;
      case "session.tool.called":
        this.onToolCalled(event);
        return;
      case "session.tool.progress":
        this.subagents.onProgress(event.data.id, event.data.metadata);
        return;
      case "session.tool.success":
      case "session.tool.failed":
        this.onToolEnded(event);
        return;
      default:
        return;
    }
  }

  /** Remember file diffs a permission request showed for a tool call. */
  noteDiffs(
    callId: string | undefined,
    session: string,
    metadata: Record<string, unknown> | undefined,
  ): void {
    const state = callId ? this.tools.get(toolKey(session, callId)) : undefined;
    const diffs = diffsOf(metadata);
    if (state && diffs) state.diffs = diffs;
  }

  /** The server died or the session closes: the turn ends, and background subagents with it. */
  stop(outcome: TurnOutcome): void {
    this.endTurn(outcome);
    this.subagents.interruptAll();
    this.tools.clear();
  }

  /** Close the current turn. Subagents in the background work on. */
  endTurn(outcome: TurnOutcome): void {
    const turnId = this.turnId;
    if (!turnId) return;
    const ok = outcome.type === "completed";
    this.subagents.endTurn(ok);
    this.closeThread(this.rootThreadId, ok);
    const ctx = { threadId: this.rootThreadId, turnId };
    this.turnId = undefined;
    this.ended.add(turnId);
    for (const [id, tool] of this.tools) {
      if (!this.subagents.ctxFor(tool.session)) this.tools.delete(id);
    }
    if (outcome.type === "completed") {
      this.opts.emit({ type: "turn.completed", ...ctx, stopReason: "end_turn" });
    } else if (outcome.type === "interrupted") {
      this.opts.emit({ type: "turn.interrupted", ...ctx, reason: outcome.reason ?? "user" });
    } else {
      this.opts.emit({
        type: "turn.failed",
        ...ctx,
        error: {
          code: outcome.code ?? "turn_failed",
          message: outcome.message,
          ...(outcome.detail ? { detail: outcome.detail } : {}),
          ...(outcome.kind ? { kind: outcome.kind } : {}),
          ...(outcome.retryAt ? { retryAt: outcome.retryAt } : {}),
        },
      });
    }
  }

  // ---------------------------------------------------------------- internals

  private onExecutionStarted(): void {
    if (this.turnId) return;
    const pending = this.pendingTurnId;
    this.pendingTurnId = undefined;
    // An execution always opens a turn: never under an id that already ended.
    const id =
      pending && !this.ended.has(pending)
        ? pending
        : `turn-${this.turnCount + 1}-${Date.now().toString(36)}`;
    this.beginTurn(id);
  }

  private onExecutionEnded(session: string, outcome: TurnOutcome): void {
    if (session === this.rootSession) this.endTurn(outcome);
    else this.subagents.executionEnded(session, outcome);
  }

  private noteModel(model: string): void {
    if (model === this.currentModel) return;
    this.currentModel = model;
    this.opts.emit({ type: "session.updated", model });
  }

  /** Complete a thread's open items, as completed or cancelled. */
  private closeThread(threadId: string, ok: boolean): void {
    this.todos.close(threadId, ok);
    for (const [id, { ctx, item }] of this.open) {
      if (ctx.threadId !== threadId) continue;
      this.opts.emit({
        type: "item.completed",
        ...ctx,
        item: { ...item, status: ok ? "completed" : "cancelled" } as Item,
      });
      this.open.delete(id);
    }
  }

  private textKey(data: { assistantMessageID: string; ordinal: number }, kind: string): string {
    return `${data.assistantMessageID}-${kind}-${data.ordinal}`;
  }

  private startText(
    event: OcEventOf<"session.text.started"> | OcEventOf<"session.reasoning.started">,
  ): void {
    const ctx = this.ctxFor(event.data.sessionID);
    if (!ctx) return;
    const reasoning = event.type === "session.reasoning.started";
    const id = this.textKey(event.data, reasoning ? "reasoning" : "text");
    if (this.open.has(id)) return;
    const item: Item = reasoning
      ? { id, kind: "reasoning", status: "in_progress", text: "" }
      : { id, kind: "assistant_message", status: "in_progress", text: "" };
    this.open.set(id, { ctx, item });
    this.opts.emit({ type: "item.started", ...ctx, item });
  }

  private deltaText(
    event: OcEventOf<"session.text.delta"> | OcEventOf<"session.reasoning.delta">,
  ): void {
    const reasoning = event.type === "session.reasoning.delta";
    const id = this.textKey(event.data, reasoning ? "reasoning" : "text");
    const open = this.open.get(id);
    if (!open || !event.data.delta) return;
    // Kept on the open item, so a turn that ends early (an interrupt) keeps what streamed.
    open.item = { ...open.item, text: streamedText(open.item) + event.data.delta } as Item;
    this.opts.emit({
      type: "item.delta",
      ...open.ctx,
      itemId: id,
      delta: { type: "text", text: event.data.delta },
    });
  }

  private endText(
    event: OcEventOf<"session.text.ended"> | OcEventOf<"session.reasoning.ended">,
  ): void {
    const reasoning = event.type === "session.reasoning.ended";
    const id = this.textKey(event.data, reasoning ? "reasoning" : "text");
    const open = this.open.get(id);
    const ctx = open?.ctx ?? this.ctxFor(event.data.sessionID);
    if (!ctx) return;
    this.open.delete(id);
    // The final text, or what streamed when the end event carries none (a cut-off step).
    const text = event.data.text || (open ? streamedText(open.item) : "");
    if (!reasoning && !text.trim() && !open) return;
    if (!reasoning) this.subagents.noteText(event.data.sessionID, text);
    const item: Item = reasoning
      ? {
          id,
          kind: "reasoning",
          status: "completed",
          text,
          ...(text.trim() ? {} : { redacted: true }),
        }
      : { id, kind: "assistant_message", status: "completed", text };
    this.opts.emit({ type: "item.completed", ...ctx, item });
  }

  private onToolInput(event: OcEventOf<"session.tool.input.started">): void {
    const { id, name, sessionID } = event.data;
    const key = toolKey(sessionID, id);
    if (this.tools.has(key)) return;
    this.tools.set(key, { id, name, input: {}, status: "in_progress", session: sessionID });
  }

  private onToolCalled(event: OcEventOf<"session.tool.called">): void {
    const { id, sessionID, input } = event.data;
    const state = this.tools.get(toolKey(sessionID, id)) ?? {
      id,
      name: "tool",
      input: {},
      status: "in_progress" as const,
      session: sessionID,
    };
    state.input = input ?? {};
    state.startedAt = Date.now();
    this.tools.set(toolKey(sessionID, id), state);
    const ctx = this.ctxFor(sessionID);
    if (!ctx) return;
    if (state.name === "subagent") {
      this.subagents.start(state, ctx, this.accountOf(sessionID));
      return;
    }
    if (state.name === "todowrite") {
      this.todos.update(ctx, state.input);
      return;
    }
    const item = toolCallItem(state, this.opts.tools);
    if (!item) return;
    this.open.set(id, { ctx, item });
    this.opts.emit({ type: "item.started", ...ctx, item });
  }

  private onToolEnded(
    event: OcEventOf<"session.tool.success"> | OcEventOf<"session.tool.failed">,
  ): void {
    const { id, sessionID } = event.data;
    const state = this.tools.get(toolKey(sessionID, id));
    if (!state) return;
    state.endedAt = Date.now();
    state.output = contentText(event.data.content);
    state.metadata = event.data.metadata;
    state.diffs = diffsOf(event.data.metadata) ?? state.diffs;
    if (event.type === "session.tool.failed") {
      const type = event.data.error.type;
      state.status =
        type === "permission.rejected" ? "declined" : type === "aborted" ? "cancelled" : "failed";
      state.error = event.data.error.message;
    } else {
      state.status = "completed";
    }
    if (this.subagents.has(id)) {
      if (state.status === "completed" && this.subagents.keepsWorking(id, state.metadata)) return;
      this.subagents.finish(
        id,
        state.status === "completed"
          ? "completed"
          : state.status === "cancelled"
            ? "interrupted"
            : "failed",
        subagentSummary(state.output || state.error || ""),
      );
      return;
    }
    if (state.name === "todowrite") return;
    const open = this.open.get(id);
    const ctx = open?.ctx ?? this.ctxFor(sessionID);
    const item = toolCallItem(state, this.opts.tools);
    if (!ctx || !item) return;
    this.open.delete(id);
    this.opts.emit({ type: "item.completed", ...ctx, item });
  }

  /** Where use counts: in the latest turn, a subagent's in the one that started it. */
  private accountOf(session: string): UsageAccount | undefined {
    return session === this.rootSession ? this.account : this.subagents.accountOf(session);
  }

  private addUsage(session: string, from: "step" | "compaction" | "total", use: CallUse): void {
    const account = this.accountOf(session);
    const more = account && (use.tokens || use.cost) ? this.totals.add(session, from, use) : null;
    if (!account || !more) return;
    const { turnId, usage } = account;
    usage.add(more.tokens, more.cost, from !== "total" && session === this.rootSession);
    this.opts.emit({
      type: "usage.updated",
      threadId: this.rootThreadId,
      turnId,
      usage: usage.snapshot(turnId === this.turnId),
    });
  }

  private notice(
    session: string,
    level: "info" | "warning",
    message: string,
    code: string,
    id?: string,
  ): void {
    const ctx = this.ctxFor(session);
    if (!ctx) return;
    this.opts.emit({
      type: "item.completed",
      ...ctx,
      item: {
        id:
          id ??
          `${code}-${ctx.turnId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "notice",
        status: "completed",
        level,
        code,
        message,
      },
    });
  }
}
