import type { AgentEvent, ItemOf } from "@agent-rishi/contracts";
import type { TurnOutcome } from "./errors";
import type { ToolState } from "./items";
import type { UsageAccount } from "./usage";

/** A thread plus the turn running in it. */
export interface ThreadCtx {
  threadId: string;
  turnId: string;
}

export type SubagentOutcome = "completed" | "failed" | "interrupted";

interface SubagentRun {
  callId: string;
  parentSession: string;
  parent: ThreadCtx;
  child: ThreadCtx;
  item: ItemOf<"subagent">;
  childSession?: string;
  /** The usage of the turn that started it, which counts its calls too. */
  account: UsageAccount | undefined;
  /** OpenCode answered the call while the subagent works on. */
  background: boolean;
  /** How its session's work ended, when that came before the call's answer. */
  ended?: SubagentOutcome;
  /** The last message of its session: the result, for a run in the background. */
  lastText?: string;
  done: boolean;
  /** Rounds of work its session did after the first was over. */
  rounds: number;
  /** One of those rounds is going on: a turn of its own in the child thread. */
  again?: boolean;
}

/**
 * OpenCode's `subagent` tool calls as child threads (§7.3). Each call opens a `subagent` item in
 * its parent thread plus a child thread, linked to the OpenCode child session that runs it
 * (from `session.created` or the tool's progress metadata). A run lasts until the call is
 * answered or its turn ends. OpenCode 2.4 answers at once and lets the subagent work on in the
 * background: such a run lasts until its own session's work ends, whatever turn runs then.
 */
export class OpenCodeSubagents {
  private readonly runs = new Map<string, SubagentRun>();
  private readonly childSessions = new Map<string, SubagentRun>();

  constructor(
    private readonly sessionId: string,
    private readonly emit: (event: AgentEvent) => void,
    /** Close the items still open in a thread (a finished subagent's child thread). */
    private readonly closeOpen: (threadId: string, ok: boolean) => void,
    /** A child session was linked to a call. */
    private readonly onSession: (session: string) => void = () => {},
  ) {}

  /** Every child session seen, working or not. */
  sessions(): string[] {
    return [...this.childSessions.keys()];
  }

  /** Whether a tool call is a subagent run of this turn. */
  has(callId: string): boolean {
    return this.runs.has(callId);
  }

  /** The child thread of a running subagent, by its OpenCode session. */
  ctxFor(session: string): ThreadCtx | undefined {
    const run = this.childSessions.get(session);
    return run && (!run.done || run.again) ? run.child : undefined;
  }

  /** Where the use of a subagent's session counts. */
  accountOf(session: string): UsageAccount | undefined {
    return this.childSessions.get(session)?.account;
  }

  /** The OpenCode sessions of the runs working in the background. */
  backgroundSessions(): string[] {
    return [...this.childSessions].flatMap(([session, r]) =>
      (r.background && !r.done) || r.again ? [session] : [],
    );
  }

  /** A message of a session: the latest is a background run's result. */
  noteText(session: string, text: string): void {
    const run = this.childSessions.get(session);
    if (run && text.trim()) run.lastText = text.trim();
  }

  /** A new child session: it belongs to its parent's subagent call that has no child yet. */
  onSessionCreated(session: string, parentSession: string): void {
    if (this.childSessions.has(session)) return;
    const run = [...this.runs.values()].find(
      (r) => !r.done && !r.childSession && r.parentSession === parentSession,
    );
    if (run) this.link(run, session);
  }

  /** The subagent tool's progress names its child session. */
  onProgress(callId: string, metadata: Record<string, unknown> | undefined): void {
    const run = this.runs.get(callId);
    const child = metadata?.sessionID;
    if (run && typeof child === "string") this.link(run, child);
  }

  start(
    state: ToolState & { session: string },
    parent: ThreadCtx,
    account: UsageAccount | undefined,
  ): void {
    if (this.runs.has(state.id)) return;
    const childThreadId = `${this.sessionId}:thread-${state.id}`;
    const agentType = typeof state.input.agent === "string" ? state.input.agent : "general";
    const description =
      typeof state.input.description === "string" ? state.input.description : undefined;
    const prompt = typeof state.input.prompt === "string" ? state.input.prompt : undefined;
    const item: ItemOf<"subagent"> = {
      id: state.id,
      kind: "subagent",
      status: "in_progress",
      childThreadId,
      agentType,
      ...(description ? { description } : {}),
      ...(prompt ? { prompt } : {}),
    };
    const run: SubagentRun = {
      callId: state.id,
      parentSession: state.session,
      parent,
      child: { threadId: childThreadId, turnId: `${state.id}-turn` },
      item,
      account,
      background: false,
      done: false,
      rounds: 0,
    };
    this.runs.set(state.id, run);
    this.emit({
      type: "thread.started",
      thread: {
        id: childThreadId,
        parentThreadId: parent.threadId,
        parentItemId: state.id,
        agentType,
        ...(description ? { title: description } : {}),
      },
    });
    this.emit({ type: "item.started", ...parent, item });
    this.emit({ type: "turn.started", ...run.child });
    // A call that names a session continues that subagent. One still at work stays its call's
    // until OpenCode says it took this one: the call may name an agent that doesn't exist.
    const named = state.input.sessionID;
    if (typeof named === "string" && !this.isWorking(named)) this.link(run, named);
  }

  private isWorking(session: string): boolean {
    const run = this.childSessions.get(session);
    return run !== undefined && (!run.done || run.again === true);
  }

  /**
   * A child session starts a round of work. One whose run was over (the result of a subagent of
   * its own came in) works on in a new turn of its thread, which counts and can be stopped.
   */
  executionStarted(session: string): void {
    const run = this.childSessions.get(session);
    if (!run?.done || run.again) return;
    run.rounds++;
    run.again = true;
    run.child = { ...run.child, turnId: `${run.callId}-turn-${run.rounds + 1}` };
    this.emit({ type: "turn.started", ...run.child });
  }

  /**
   * Whether an answered call's subagent works on in the background (the answer's metadata says it
   * is `running`); one whose work is already over ends here.
   */
  keepsWorking(callId: string, metadata: Record<string, unknown> | undefined): boolean {
    const run = this.runs.get(callId);
    if (!run || metadata?.status !== "running") return false;
    if (typeof metadata.sessionID === "string") this.link(run, metadata.sessionID);
    // Without its session nothing would tell when the work ends.
    if (!run.childSession) return false;
    run.background = true;
    if (run.ended) this.finishRun(run, run.ended, run.lastText);
    return true;
  }

  /** A subagent's session finished a round of work. */
  executionEnded(session: string, outcome: TurnOutcome): void {
    const run = this.childSessions.get(session);
    if (run?.again) {
      run.again = false;
      this.endChildTurn(run, outcome.type, outcome.type === "failed" ? outcome.message : undefined);
    }
    if (!run || run.done) return;
    run.ended = outcome.type;
    const failed = outcome.type === "failed" ? outcome.message : undefined;
    if (run.background) this.finishRun(run, outcome.type, failed ?? run.lastText);
  }

  /** The subagent tool call ended. */
  finish(callId: string, outcome: SubagentOutcome, summary?: string): void {
    const run = this.runs.get(callId);
    if (run) this.finishRun(run, outcome, summary);
  }

  /** The turn ended: finish its runs still going, except those in the background. */
  endTurn(ok: boolean): void {
    for (const run of [...this.runs.values()]) {
      if (!run.done && !run.background) this.finishRun(run, ok ? "completed" : "interrupted");
      if (run.done) this.forget(run);
    }
  }

  /** OpenCode itself stopped: nothing works on. */
  interruptAll(): void {
    for (const run of this.childSessions.values()) {
      if (!run.again) continue;
      run.again = false;
      this.endChildTurn(run, "interrupted");
    }
    for (const run of [...this.runs.values()]) {
      if (!run.done) this.finishRun(run, "interrupted");
      this.forget(run);
    }
  }

  /** The call is over. Its session stays known: it may work again, and what that uses counts. */
  private forget(run: SubagentRun): void {
    this.runs.delete(run.callId);
  }

  private link(run: SubagentRun, session: string): void {
    if (run.childSession === session) return;
    // A later call took this subagent over: what it does from here on is that call's.
    const before = this.childSessions.get(session);
    if (before && !before.done) this.finishRun(before, "completed", before.lastText);
    run.childSession = session;
    this.childSessions.set(session, run);
    this.onSession(session);
  }

  private finishRun(run: SubagentRun, outcome: SubagentOutcome, summary?: string): void {
    if (run.done) return;
    run.done = true;
    this.endChildTurn(run, outcome, summary);
    const status =
      outcome === "completed" ? "completed" : outcome === "failed" ? "failed" : "cancelled";
    this.emit({
      type: "item.completed",
      ...run.parent,
      item: { ...run.item, status, ...(summary ? { summary } : {}) },
    });
  }

  private endChildTurn(run: SubagentRun, outcome: SubagentOutcome, summary?: string): void {
    this.closeOpen(run.child.threadId, outcome === "completed");
    if (outcome === "completed") {
      this.emit({ type: "turn.completed", ...run.child, stopReason: "end_turn" });
    } else if (outcome === "failed") {
      this.emit({
        type: "turn.failed",
        ...run.child,
        error: { message: summary || "Subagent failed" },
      });
    } else {
      this.emit({ type: "turn.interrupted", ...run.child, reason: "user" });
    }
  }
}
