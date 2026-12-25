/**
 * Shell wildcards over `/`-separated paths: `*`, `?`, `[...]`, and `**`, which before a slash
 * stands for zero or more folders. The policy uses them to tell whether a path pattern or a
 * search's name filter reaches Agent Rishi's own home or its credential files (§11.2).
 */

/** True when a path holds a wildcard. */
export const WILDCARD = /[*?[]/;

type Token =
  | { kind: "char"; char: string }
  /** `?`: one character, never `/`. */
  | { kind: "one" }
  /** `[...]`, as a regular expression character class body. */
  | { kind: "class"; body: string }
  /** `*`: any text without `/`. */
  | { kind: "star" }
  /** `**` not before a slash: any text. */
  | { kind: "any" }
  /** `**` and the slash after it: zero or more folders. */
  | { kind: "folders" };

/** The pattern's tokens; its first `literal` characters are plain characters, whatever they are. */
function tokens(pattern: string, literal = 0): Token[] {
  const out: Token[] = [...pattern.slice(0, literal)].map((char) => ({ kind: "char", char }));
  for (let i = literal; i < pattern.length; i += 1) {
    const c = pattern[i] as string;
    if (c === "*" && pattern[i + 1] === "*") {
      const folders = pattern[i + 2] === "/";
      out.push({ kind: folders ? "folders" : "any" });
      i += folders ? 2 : 1;
    } else if (c === "*") {
      out.push({ kind: "star" });
    } else if (c === "?") {
      out.push({ kind: "one" });
    } else if (c === "[" && classAt(pattern, i)) {
      const { body, end } = classAt(pattern, i) as { body: string; end: number };
      out.push({ kind: "class", body });
      i = end;
    } else {
      out.push({ kind: "char", char: c });
    }
  }
  return out;
}

/** POSIX character classes inside brackets (`[[:alpha:]_]`), as regular expression classes. */
const CLASSES: Record<string, string> = {
  alpha: "a-zA-Z",
  digit: "0-9",
  alnum: "a-zA-Z0-9",
  upper: "A-Z",
  lower: "a-z",
  word: "\\w",
  space: "\\s",
  blank: " \\t",
  punct: "!-\\/:-@\\[-`{-~",
  xdigit: "0-9a-fA-F",
};
/** One item of a bracket expression: `[:name:]`, `[=x=]`, `[.x.]`. */
const BRACKET_ITEM = /\[([:=.])((?:(?!\1\]).)*)\1\]/y;

/**
 * The bracket expression at `start`, as a regular expression class body, and where its `]` is.
 * Undefined when it has no end, so its `[` is text. One with an item that isn't known matches any
 * character: a pattern must not look narrower than it is.
 */
function classAt(pattern: string, start: number): { body: string; end: number } | undefined {
  let i = start + 1;
  const negated = pattern[i] === "!" || pattern[i] === "^";
  if (negated) i += 1;
  let body = "";
  let known = true;
  for (let first = true; i < pattern.length; first = false) {
    const c = pattern[i] as string;
    if (c === "]" && !first) {
      return { body: known ? (negated ? "^" : "") + body : "\\s\\S", end: i };
    }
    BRACKET_ITEM.lastIndex = i;
    const item = c === "[" ? BRACKET_ITEM.exec(pattern) : null;
    if (item) {
      const [text, kind, name = ""] = item;
      const found = kind === ":" ? CLASSES[name] : name.length === 1 ? escaped(name) : undefined;
      if (found === undefined) known = false;
      else body += found;
      i += text.length;
    } else {
      body += c === "-" ? c : escaped(c);
      i += 1;
    }
  }
  return undefined;
}

const escaped = (c: string) => c.replace(/[\\\][^-]/, "\\$&");

/** A wildcard to test names and paths with. */
export interface Wildcard {
  test: (text: string) => boolean;
}

/**
 * A wildcard over a `/`-separated path. Its first `literal` characters match as themselves.
 * Undefined when malformed. It runs as an automaton, not as a regular expression: agents write
 * these, and `**?**?…` would take a regular expression for ever.
 */
export function wildcardPattern(
  pattern: string,
  ignoreCase: boolean,
  literal = 0,
): Wildcard | undefined {
  const run = automaton(pattern, ignoreCase, literal);
  if (!run) return undefined;
  return {
    test: (text) => {
      let states = run.start;
      for (const ch of text) {
        states = run.step(states, ch);
        if (states.size === 0) return false;
      }
      return run.accepts(states);
    },
  };
}

const DIGITS = [..."0123456789"];

/** A pattern run as a small automaton over its input, one character at a time. */
interface Automaton {
  /** The states before any input. */
  start: Set<number>;
  /** The states after `ch`, from `states`. */
  step: (states: Iterable<number>, ch: string) => Set<number>;
  /** True when one of `states` is the whole pattern matched. */
  accepts: (states: Set<number>) => boolean;
}

/** The characters of the folder names Agent Rishi gives sessions (`session-<id>-<random>`). */
const FOLDER_CHARS = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"];

/**
 * True when `pattern` matches `prefix` followed by some run of digits: whether a wildcard reaches
 * any of a numbered family of files, such as the copies Agent Rishi keeps of a damaged file
 * (`remote-access.json.invalid-<timestamp>`). The pattern's first `literal` characters match as
 * themselves. Undefined when it is malformed.
 */
export function wildcardMatchesNumbered(
  pattern: string,
  prefix: string,
  ignoreCase: boolean,
  literal = 0,
): boolean | undefined {
  const run = automaton(pattern, ignoreCase, literal);
  if (!run) return undefined;
  let states = run.start;
  for (const ch of prefix) {
    states = run.step(states, ch);
    if (states.size === 0) return false;
  }
  return run.accepts(afterRun(run, states, DIGITS));
}

/**
 * True when `pattern` matches one of the session folders Agent Rishi makes, or the file `name` in
 * one: whether a wildcard reaches the sessions' private files. `start` is where the folders'
 * paths begin (`/`-separated, `<folder>/session-`), and the rest of a folder's name is letters,
 * digits, `_` and `-`. The pattern's first `literal` characters match as themselves. Undefined
 * when it is malformed.
 */
export function wildcardMatchesSessionFile(
  pattern: string,
  start: string,
  name: string,
  ignoreCase: boolean,
  literal = 0,
): boolean | undefined {
  const run = automaton(pattern, ignoreCase, literal);
  if (!run) return undefined;
  let states = run.start;
  for (const ch of start) {
    states = run.step(states, ch);
    if (states.size === 0) return false;
  }
  const folders = afterRun(run, states, FOLDER_CHARS);
  if (run.accepts(folders)) return true;
  let file: Set<number> = folders;
  for (const ch of `/${name}`) {
    file = run.step(file, ch);
    if (file.size === 0) return false;
  }
  return run.accepts(file);
}

/** Every state a run of one or more of `alphabet`'s characters leads to from `states`. */
function afterRun(run: Automaton, states: Set<number>, alphabet: readonly string[]): Set<number> {
  const seen = new Set<number>();
  let frontier: Set<number> = states;
  while (frontier.size > 0) {
    const found = new Set<number>();
    for (const d of alphabet) {
      for (const s of run.step(frontier, d)) {
        if (!seen.has(s)) found.add(s);
      }
    }
    for (const s of found) seen.add(s);
    frontier = found;
  }
  return seen;
}

/**
 * True when `pattern` matches the folder `folder` itself or some path inside it (`folder/…`):
 * whether a wildcard over `/`-separated paths reaches into Agent Rishi's home from a folder above it
 * (`~/.c?deden/agent-rishi.db`, `~/.agent-rishi*`). Every token can match some text, so a pattern still
 * alive after `folder/` matches something inside. The pattern's first `literal` characters match
 * as themselves. Undefined when it is malformed.
 */
export function wildcardReaches(
  pattern: string,
  folder: string,
  ignoreCase: boolean,
  literal = 0,
): boolean | undefined {
  const run = automaton(pattern, ignoreCase, literal);
  if (!run) return undefined;
  let states = run.start;
  for (const ch of folder.replace(/\/+$/, "")) {
    states = run.step(states, ch);
    if (states.size === 0) return false;
  }
  return run.accepts(states) || run.step(states, "/").size > 0;
}

/** `pattern`'s automaton, or undefined when it is malformed. */
function automaton(pattern: string, ignoreCase: boolean, literal: number): Automaton | undefined {
  const toks = tokens(pattern, literal);
  const classes = new Map<number, RegExp>();
  try {
    toks.forEach((t, i) => {
      if (t.kind === "class") classes.set(i, new RegExp(`^[${t.body}]$`, ignoreCase ? "i" : ""));
    });
  } catch {
    return undefined;
  }
  const same = (a: string, b: string) =>
    ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b;
  // State 2i: before token i. State 2i+1: inside the `**/` at token i, before its closing slash.
  // State 2n: the whole pattern matched.
  const closure = (states: Set<number>) => {
    for (const s of states) {
      const t = toks[s / 2];
      if (s % 2 === 0 && (t?.kind === "star" || t?.kind === "any" || t?.kind === "folders")) {
        states.add(s + 2);
      }
    }
    return states;
  };
  const step = (states: Iterable<number>, ch: string) => {
    const next = new Set<number>();
    for (const s of states) {
      if (s % 2 === 1) {
        next.add(s);
        if (ch === "/") next.add(s + 1);
        continue;
      }
      const t = toks[s / 2];
      switch (t?.kind) {
        case "char":
          if (same(t.char, ch)) next.add(s + 2);
          break;
        case "one":
          if (ch !== "/") next.add(s + 2);
          break;
        case "class":
          if (classes.get(s / 2)?.test(ch)) next.add(s + 2);
          break;
        case "star":
          if (ch !== "/") next.add(s);
          break;
        case "any":
          next.add(s);
          break;
        case "folders":
          next.add(s + 1);
          if (ch === "/") next.add(s + 2);
          break;
      }
    }
    return closure(next);
  };
  const end = 2 * toks.length;
  return { start: closure(new Set([0])), step, accepts: (states) => states.has(end) };
}
