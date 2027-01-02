import type { AgentEvent, ErrorKind } from "@agent-rishi/contracts";
import { headOf, tailOf } from "../util/text";
import { AcpRpcError } from "./rpc";

const AUTH =
  /\bauth|unauthori[sz]ed|not logged in|log ?in required|sign ?in|api key|credential|forbidden/i;
const CONTEXT = /context (window|length)|too long|maximum context|prompt is too long|token limit/i;
const LIMIT =
  /usage limit|rate limit|quota|too many requests|limit reached|exceeded|out of (credits|requests)/i;
const TRANSIENT =
  /overload|unavailable|timeout|timed out|econnreset|connection|network|socket|stream|temporar|try again/i;

/** The turn's final assistant message, when it ended on assistant text. */
export interface AcpLastMessage {
  /** All text accumulated in the final `assistant_message` item. */
  text: string;
  /** The text of the final `agent_message_chunk` notification in that item. */
  lastChunk: string;
}

/** How a turn on an ACP agent ended. */
export type AcpTurnOutcome =
  | { type: "completed"; stopReason?: string }
  | { type: "interrupted"; reason?: "user" | "provider" | "runner_restart" }
  | {
      type: "failed";
      message: string;
      code?: string;
      detail?: string;
      kind?: ErrorKind;
      retryable?: boolean;
      retryAt?: string;
    };

/**
 * Classify a failed prompt (§7.3 `ErrorInfo.kind`) from the agent's JSON-RPC error: auth
 * failures, a full context, usage limits, and transient trouble (the agent exiting, a dropped
 * connection); anything else is fatal. ACP agents report errors as text, so this reads it.
 */
export function classifyAcpError(error: unknown): ErrorKind {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const data = error instanceof AcpRpcError && error.data !== undefined ? safeJson(error.data) : "";
  const text = `${message} ${data}`;
  if (error instanceof AcpRpcError && error.code === -32000 && /exited|not running/.test(message)) {
    return "transient";
  }
  if (AUTH.test(text)) return "auth";
  if (CONTEXT.test(text)) return "context_full";
  if (LIMIT.test(text)) return "usage_limit";
  if (TRANSIENT.test(text)) return "transient";
  return "fatal";
}

/** A failed prompt as a turn outcome. */
export function failedPrompt(error: unknown, label: string): AcpTurnOutcome {
  const message = error instanceof Error ? error.message : String(error);
  const data =
    error instanceof AcpRpcError && error.data !== undefined ? safeJson(error.data) : undefined;
  return {
    type: "failed",
    code: "prompt_failed",
    message: message || `${label} turn failed`,
    kind: classifyAcpError(error),
    ...(data ? { detail: headOf(data, 2000) } : {}),
  };
}

/** The agent process exited: the turn fails as transient, and the next message resumes. */
export function exitedOutcome(label: string, code: number | null, stderr: string): AcpTurnOutcome {
  return {
    type: "failed",
    code: "provider_exited",
    kind: "transient",
    message: `${label} exited (code ${code ?? "unknown"})`,
    ...(stderr ? { detail: tailOf(stderr, 2000) } : {}),
  };
}

/** A notice for a turn the agent cut short at a limit, if it did. */
export function stopNotice(stopReason: string | undefined, label: string): string | undefined {
  if (stopReason === "max_tokens") return `${label} stopped: the response hit its token limit.`;
  if (stopReason === "max_turn_requests")
    return `${label} stopped: the turn hit its request limit.`;
  return undefined;
}

/** Let an agent classify an `end_turn` whose last message is actually a failure (e.g. quota). */
export function endOutcomeFor(
  stopReason: string | undefined,
  last: AcpLastMessage | undefined,
  check: ((last: AcpLastMessage) => AcpTurnOutcome | undefined) | undefined,
): AcpTurnOutcome | undefined {
  if (stopReason !== "end_turn" || !last || !check) return undefined;
  return check(last);
}

/** Build the normalized turn-end `AgentEvent` for an `AcpTurnOutcome`. */
export function turnEndEvent(
  ctx: { threadId: string; turnId: string },
  outcome: AcpTurnOutcome,
): AgentEvent {
  if (outcome.type === "completed") {
    return { type: "turn.completed", ...ctx, stopReason: outcome.stopReason ?? "end_turn" };
  }
  if (outcome.type === "interrupted") {
    return { type: "turn.interrupted", ...ctx, reason: outcome.reason ?? "user" };
  }
  return {
    type: "turn.failed",
    ...ctx,
    error: {
      code: outcome.code ?? "turn_failed",
      message: outcome.message,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
      ...(outcome.kind ? { kind: outcome.kind } : {}),
      ...(outcome.retryable !== undefined ? { retryable: outcome.retryable } : {}),
      ...(outcome.retryAt ? { retryAt: outcome.retryAt } : {}),
    },
  };
}

/** Final outcome of a prompt once its stop reason and optional last-message check are known. */
export function resolveTurnOutcome(
  stopReason: string | undefined,
  label: string,
  interrupted: boolean,
  ended: AcpTurnOutcome | undefined,
): AcpTurnOutcome {
  const outcome = ended ?? stopOutcome(stopReason, label);
  return interrupted && outcome.type === "completed" ? { type: "interrupted" } : outcome;
}

/**
 * Drive a turn's prompt chain (initial prompt, steers, follow-ups) until it stops or the turn
 * changes. Stops before flushing held steers or follow-ups if `endOutcome` reports a failure.
 */
export async function settleAcpTurn<TResult extends { stopReason?: string }>(deps: {
  turnId: string;
  label: string;
  currentTurnId: () => string | undefined;
  interrupted: () => boolean;
  settle: () => Promise<TResult | undefined>;
  flush: () => boolean;
  holding: () => boolean;
  nextFollowUp: () => string | undefined;
  pushFollowUp: (text: string) => void;
  lastMessage: () => AcpLastMessage | undefined;
  endOutcome?: (last: AcpLastMessage) => AcpTurnOutcome | undefined;
  isRefusalStop?: (result: TResult) => boolean;
}): Promise<{ result?: TResult; outcome: AcpTurnOutcome } | undefined> {
  let result: TResult | undefined;
  let ended: AcpTurnOutcome | undefined;
  for (;;) {
    result = await deps.settle();
    if (deps.currentTurnId() !== deps.turnId) return undefined;
    ended = deps.interrupted()
      ? undefined
      : endOutcomeFor(result?.stopReason, deps.lastMessage(), deps.endOutcome);
    const refusalStop = Boolean(result && deps.isRefusalStop?.(result));
    if (deps.interrupted() || (result?.stopReason !== "end_turn" && !refusalStop) || ended) break;
    if (!refusalStop && deps.holding() && deps.flush()) continue;
    const follow = deps.nextFollowUp();
    if (!follow) break;
    deps.pushFollowUp(follow);
  }
  return {
    ...(result ? { result } : {}),
    outcome: resolveTurnOutcome(result?.stopReason, deps.label, deps.interrupted(), ended),
  };
}

/** A `session/prompt` stop reason as a turn outcome. */
export function stopOutcome(stopReason: string | undefined, label: string): AcpTurnOutcome {
  switch (stopReason) {
    case "cancelled":
      return { type: "interrupted", reason: "user" };
    case "refusal":
      return {
        type: "failed",
        code: "refusal",
        message: `${label} refused to continue this turn.`,
        kind: "fatal",
      };
    default:
      return { type: "completed", stopReason: stopReason || "end_turn" };
  }
}

function safeJson(value: unknown): string {
  try {
    return typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return "";
  }
}
