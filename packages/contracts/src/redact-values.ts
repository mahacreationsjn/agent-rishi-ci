import type { AgentEvent, AgentEventOf } from "./agent-events";
import { REDACTED } from "./redact";

/**
 * Hiding exact secret values (Vault values, a session's API key) wherever they appear in
 * stored text (`docs/foundation.md` §3.4). The server runs it on every event before its event
 * log stores it; the runner runs it on a key-based session's events before its journal stores
 * them. Pure: text in, text out.
 */

/**
 * The shortest piece of a value hidden at the edge of a streamed chunk. A value split across
 * chunks leaves at most this many characters less one in any chunk.
 */
export const FRAGMENT_MIN = 4;

/** Values longest first, so one that contains another is hidden whole. */
export function sortValues(values: Iterable<string>): string[] {
  return [...new Set(values)].filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
}

/**
 * `values` and how JSON text writes each: a tool's input streams as JSON source, where a quote, a
 * backslash or a line end in a value is escaped, and by some writers `/` and all beyond ASCII too.
 */
export function withEscapes(values: readonly string[]): string[] {
  const all = new Set(values);
  for (const value of values) {
    const json = JSON.stringify(value).slice(1, -1);
    all.add(json);
    all.add(json.replaceAll("/", "\\/"));
    all.add(
      json.replace(/[^\0-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`),
    );
  }
  return sortValues(all);
}

/** `text` with every whole value replaced by `[redacted]`. */
export function hideValues(text: string, values: readonly string[]): string {
  let out = text;
  for (const value of values) if (out.includes(value)) out = out.split(value).join(REDACTED);
  return out;
}

/**
 * What stands where text was left out: `shorten`, `headOf`, `tailOf` and `toolOutput` of the
 * providers, the runner's page snapshots and its setup output.
 */
const CUTS = ["…", "\n...", "\n# ... truncated", "\n[output truncated]"] as const;

/**
 * `hideValues` for text that may have been cut before it got here (titles, errors, long output): a
 * value's start right before a cut, or its end right after one, is hidden too, from
 * `FRAGMENT_MIN` characters on.
 */
export function hideCut(text: string, values: readonly string[]): string {
  let out = hideValues(text, values);
  if (!CUTS.some((cut) => out.includes(cut))) return out;
  for (const value of values) {
    if (value.length > FRAGMENT_MIN) out = hideAfterCut(hideBeforeCut(out, value), value);
  }
  return out;
}

function hideBeforeCut(text: string, value: string): string {
  const head = value.slice(0, FRAGMENT_MIN);
  let out = "";
  let from = 0;
  for (let at = text.indexOf(head); at !== -1; at = text.indexOf(head, Math.max(from, at + 1))) {
    let end = at + FRAGMENT_MIN;
    while (end - at < value.length && text[end] === value[end - at]) end += 1;
    if (!CUTS.some((cut) => text.startsWith(cut, end))) continue;
    out += text.slice(from, at) + REDACTED;
    from = end;
  }
  return out + text.slice(from);
}

function hideAfterCut(text: string, value: string): string {
  const tail = value.slice(-FRAGMENT_MIN);
  let out = "";
  let from = 0;
  for (let at = text.indexOf(tail); at !== -1; at = text.indexOf(tail, at + 1)) {
    let start = at;
    let left = value.length - FRAGMENT_MIN;
    while (left > 0 && start > from && text[start - 1] === value[left - 1]) {
      start -= 1;
      left -= 1;
    }
    if (start <= from || text[start - 1] !== "…") continue;
    out += text.slice(from, start) + REDACTED;
    from = at + FRAGMENT_MIN;
  }
  return out + text.slice(from);
}

/** Where `text` ends with the start of `value` (at least `FRAGMENT_MIN` long), or -1. */
export function tailStart(text: string, value: string): number {
  const head = value.slice(0, FRAGMENT_MIN);
  const from = Math.max(0, text.length - (value.length - 1));
  for (let at = text.indexOf(head, from); at !== -1; at = text.indexOf(head, at + 1)) {
    if (value.startsWith(text.slice(at))) return at;
  }
  return -1;
}

/** How long a start of `text` is that ends `value` (at least `FRAGMENT_MIN`), or 0. */
function headLength(text: string, value: string): number {
  const tail = value.slice(-FRAGMENT_MIN);
  const limit = Math.min(text.length, value.length - 1);
  let found = 0;
  for (let at = text.indexOf(tail); at !== -1 && at + FRAGMENT_MIN <= limit; ) {
    const end = at + FRAGMENT_MIN;
    if (value.endsWith(text.slice(0, end))) found = end;
    at = text.indexOf(tail, at + 1);
  }
  return found;
}

/**
 * Like `hideValues`, for one chunk of streamed text: a value can arrive split across chunks, so
 * a chunk that lies inside a value, ends with a value's start or starts with its end is hidden
 * there too.
 */
export function hideFragments(text: string, values: readonly string[]): string {
  let out = hideValues(text, values);
  for (const value of values) {
    if (out.length >= FRAGMENT_MIN && value.includes(out)) return REDACTED;
    const at = tailStart(out, value);
    if (at !== -1) out = out.slice(0, at) + REDACTED;
    const length = headLength(out, value);
    if (length > 0) out = REDACTED + out.slice(length);
  }
  return out;
}

/**
 * `value` with `hide` applied to every string in it, property names included; the same object
 * when nothing changed.
 */
export function redactDeep<T>(value: T, hide: (text: string) => string): T {
  if (typeof value === "string") return hide(value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((v) => {
      const r = redactDeep(v, hide);
      if (r !== v) changed = true;
      return r;
    });
    return (changed ? next : value) as T;
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const r = redactDeep(v, hide);
      // A value can be a property name too (a tool input's JSON keyed by it).
      const name = hide(k);
      if (r !== v || name !== k) changed = true;
      next[name] = r;
    }
    return (changed ? next : value) as T;
  }
  return value;
}

/** How long the end of `text` is that could still begin one of `values` (0 when none could). */
export function openPrefixLength(text: string, values: readonly string[]): number {
  let longest = 0;
  for (const value of values) {
    for (let k = Math.min(text.length, value.length - 1); k > longest; k--) {
      if (text.endsWith(value.slice(0, k))) {
        longest = k;
        break;
      }
    }
  }
  return longest;
}

type DeltaEvent = AgentEventOf<"item.delta">;

/** The streamed text of a delta (`partialJson` for tool input). */
const deltaText = (event: DeltaEvent) =>
  event.delta.type === "tool_input" ? event.delta.partialJson : event.delta.text;

const withDeltaText = (event: DeltaEvent, text: string): DeltaEvent =>
  ({
    ...event,
    delta:
      event.delta.type === "tool_input"
        ? { ...event.delta, partialJson: text }
        : { ...event.delta, text },
  }) as DeltaEvent;

/**
 * One stream of deltas: an item's text of one kind. Tool output's stdout and stderr are one
 * stream, as they fill the same output in the order they come: a piece held back from one goes
 * out, in order, in front of the next piece of either.
 */
const streamOf = (event: DeltaEvent) =>
  [event.threadId, event.turnId, event.itemId, event.delta.type].join("\u0000");

/**
 * Hides values in one session's agent events, streamed deltas included. A delta can carry any
 * piece of a value, down to one character, so the end of each stream that could still begin a
 * value is held back and goes out in front of that stream's next delta, where the whole value
 * is hidden. What is held when its turn ends goes out then, hidden if it is `FRAGMENT_MIN`
 * characters or more; an item's update or completion carries its whole text, so what was held
 * for it is dropped. Whatever the split, no value reaches the events it returns.
 */
export class DeltaRedactor {
  private readonly held = new Map<string, { event: DeltaEvent; text: string }>();

  private readonly values: readonly string[];

  constructor(values: readonly string[]) {
    this.values = withEscapes(values);
  }

  /** The events to send for `event`, in order: none (all of it held back), one, or more. */
  push(event: AgentEvent): AgentEvent[] {
    const hide = (s: string) => hideValues(s, this.values);
    if (event.type === "item.delta") {
      const stream = streamOf(event);
      const text = hide((this.held.get(stream)?.text ?? "") + deltaText(event));
      const keep = openPrefixLength(text, this.values);
      if (keep > 0) this.held.set(stream, { event, text: text.slice(text.length - keep) });
      else this.held.delete(stream);
      const sent = text.slice(0, text.length - keep);
      return sent ? [withDeltaText(redactDeep(event, hide), sent)] : [];
    }
    const out: AgentEvent[] = [];
    if (event.type === "item.updated" || event.type === "item.completed") {
      for (const [stream, h] of this.held) {
        if (h.event.itemId === event.item.id && h.event.turnId === event.turnId) {
          this.held.delete(stream);
        }
      }
    } else if (
      event.type === "turn.completed" ||
      event.type === "turn.failed" ||
      event.type === "turn.interrupted"
    ) {
      for (const [stream, h] of this.held) {
        if (h.event.turnId !== event.turnId) continue;
        this.held.delete(stream);
        const text = h.text.length >= FRAGMENT_MIN ? REDACTED : h.text;
        out.push(withDeltaText(redactDeep(h.event, hide), text));
      }
    }
    out.push(redactDeep(event, (s) => hideCut(s, this.values)));
    return out;
  }
}
