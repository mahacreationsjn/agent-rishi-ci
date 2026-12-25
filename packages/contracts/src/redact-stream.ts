import { REDACTED } from "./redact";
import { FRAGMENT_MIN, hideFragments, tailStart } from "./redact-values";

/** Streams remembered at a time; the one that was quiet longest goes first. */
const MOST_STREAMS = 1_000;

/**
 * Hides values in streamed text whose every piece is stored and shown at once, so none can be held
 * back (`DeltaRedactor` holds them). It remembers the end of each stream: from `FRAGMENT_MIN`
 * characters of a value on, the rest of it is hidden, however small the pieces.
 */
export class StreamTails {
  private readonly tails = new Map<string, string>();

  /** `piece`, the next of `stream`, with every part of a value hidden. `values`: longest first. */
  hide(stream: string, piece: string, values: readonly string[]): string {
    const longest = values[0]?.length ?? 0;
    if (longest === 0 || piece === "") return piece;
    const before = this.tails.get(stream) ?? "";
    const text = before + piece;
    const parts: Array<[from: number, to: number]> = [];
    for (const value of values) {
      for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length))
        parts.push([at, at + value.length]);
      const open = value.length > FRAGMENT_MIN ? tailStart(text, value) : -1;
      if (open !== -1) parts.push([open, text.length]);
    }
    this.tails.delete(stream);
    this.tails.set(stream, text.slice(1 - longest));
    if (this.tails.size > MOST_STREAMS) this.end(this.tails.keys().next().value as string);

    let out = "";
    let at = before.length;
    for (const [from, to] of parts.sort((a, b) => a[0] - b[0])) {
      if (to <= at) continue;
      if (from > at) out += text.slice(at, from);
      out += REDACTED;
      at = to;
    }
    out += text.slice(at);
    // A stream that began before this was watching: what one piece shows by itself.
    return hideFragments(out, values);
  }

  /** The stream is over: what comes under its name next is another one. */
  end(stream: string): void {
    this.tails.delete(stream);
  }
}
