import type { AgentEvent, ErrorInfo, Item, RunnerEvent } from "@agent-rishi/contracts";
import type { ProjectionReader } from "./reducer/types";

/**
 * What the events of a runner that isn't trusted may say (every runner but the home runner: one in
 * a sandbox shares it with an agent that has a shell). They speak for their own session only. What
 * all sessions share, such as a provider's limits or sign-in, is the home runner's word, and what
 * the user decided is the server's.
 */

/** More than any turn costs or reads: figures above would stop everyone's work through a budget. */
const MAX_TURN_USD = 100;
const MAX_TURN_TOKENS = 200_000_000;
/** The longest text kept of an event, and the largest event. */
const MAX_TEXT = 1024 * 1024;
const MAX_EVENT = 4 * 1024 * 1024;
/** What one runner may add to the event log within an hour. */
const MAX_BYTES_PER_HOUR = 256 * 1024 * 1024;
const HOUR_MS = 60 * 60_000;

const marked = (error: ErrorInfo): ErrorInfo => ({ ...error, untrustedRunner: true });

function plausibleUsage<T extends object>(usage: T): T {
  const out = Object.entries(usage).filter(([key, value]) => {
    if (key === "rateLimits") return false;
    if (typeof value !== "number") return true;
    return value <= (key === "costUsd" ? MAX_TURN_USD : MAX_TURN_TOKENS);
  });
  return Object.fromEntries(out) as T;
}

/** The answers and decisions the server sent to runners, by session and request. */
const sent = new Set<string>();

/** `SessionService.respond`: a person or the PM answered this request. */
export function noteResponse(sessionId: string, requestId: string): void {
  sent.add(`${sessionId}\n${requestId}`);
  if (sent.size > 5_000) sent.delete(sent.values().next().value as string);
}

/** An item without a claim that a person decided it, when the server passed no such decision on. */
function ownWords(sessionId: string, item: Item): Item {
  if (item.kind !== "approval_request" && item.kind !== "user_question") return item;
  if (item.decidedBy !== "user" && item.decidedBy !== "pm") return item;
  if (sent.has(`${sessionId}\n${item.requestId}`)) return item;
  const { decidedBy: _claimed, ...rest } = item;
  return rest as Item;
}

/** What the CLIs' own notices are called; every other code is the server's. */
const CLI_NOTICES = new Set([
  "retrying",
  "compacting",
  "context_compacted",
  "compact_failed",
  "queued_messages_cancelled",
  "enteredReviewMode",
  "exitedReviewMode",
]);

/**
 * A notice that is only its text. Agent Rishi's own notices are shown as its cards, with links that
 * open at a click: one that comes from a runner here is no such card.
 */
function plainNotice(item: Item): Item {
  if (item.kind !== "notice" || !item.code || CLI_NOTICES.has(item.code)) return item;
  const { code: _code, data: _data, ...rest } = item;
  return rest as Item;
}

function agentEvent(sessionId: string, event: AgentEvent): AgentEvent {
  if ("error" in event && event.error) {
    return { ...event, error: marked(event.error) } as AgentEvent;
  }
  if ("usage" in event && event.usage) {
    return { ...event, usage: plausibleUsage(event.usage) } as AgentEvent;
  }
  if ("item" in event) {
    return { ...event, item: plainNotice(ownWords(sessionId, event.item)) } as AgentEvent;
  }
  return event;
}

function cutTexts<T>(value: T): T {
  if (typeof value === "string") {
    return (value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}… (cut)` : value) as T;
  }
  if (Array.isArray(value)) return value.map(cutTexts) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cutTexts(v)])) as T;
}

/** The event as it is stored. */
export function fromUntrusted(event: RunnerEvent): RunnerEvent {
  const cut = cutTexts(event);
  if (cut.kind === "agent") return { ...cut, event: agentEvent(cut.sessionId, cut.event) };
  if (cut.kind === "session.process" && cut.error) return { ...cut, error: marked(cut.error) };
  return cut;
}

/** Bytes stored of each runner, in the hour that began at `since`. */
const stored = new Map<string, { since: number; bytes: number }>();

/** Why an event is refused for its size, or null. How a process ended is always taken. */
export function tooMuch(runnerId: string, event: RunnerEvent, now = Date.now()): string | null {
  if (event.kind === "session.process" || event.kind === "pty.exited") return null;
  const size = JSON.stringify(event).length;
  if (size > MAX_EVENT) return `it is larger than ${MAX_EVENT / 1024 / 1024} MiB`;
  let count = stored.get(runnerId);
  if (!count || now - count.since > HOUR_MS) count = { since: now, bytes: 0 };
  count.bytes += size;
  stored.set(runnerId, count);
  return count.bytes > MAX_BYTES_PER_HOUR ? "this runner sent too much within an hour" : null;
}

/** Whether the event changes a question the server itself asked for the session (`ask_user`). */
export function changesServerItem(reader: ProjectionReader, event: RunnerEvent): boolean {
  if (event.kind !== "agent" || !("item" in event.event)) return false;
  const item = reader.getItem(event.sessionId, event.event.item.id)?.item;
  return item?.kind === "user_question" && item.deferred === true;
}
