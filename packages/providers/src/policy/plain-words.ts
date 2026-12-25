/**
 * The words of a plain command line, for `./plain-shell`: one reader for each shell, which takes
 * the next word exactly as that shell passes it to a program, or refuses the line.
 */

/**
 * The shells a line can be read for. `auto` isn't one: `readings` lists what it may be. `other`
 * is one with mostly a POSIX shell's words (fish).
 */
export type PlainShell = "posix" | "powershell" | "cmd" | "other";

/** One word of a simple command, as the program receives it. */
export interface PlainWord {
  text: string;
  /** Holds an unquoted `*`, `?` or `[`: the shell or the program may expand it to file names. */
  glob: boolean;
}

/** Thrown for a line that isn't plain; `./plain-shell` turns it into the reason. */
export class Refused extends Error {}

export function refuse(what: string): never {
  throw new Refused(`${what} is not allowed in a read-only session`);
}

export const EXPANSION =
  "Variables and $'…' quoting are not allowed in a read-only session; write the value out";
const SUBSTITUTION = "Command substitution is not allowed in a read-only session";
/** Characters that mean themselves outside quotes in every shell, beside letters and digits. */
const PLAIN = new Set("_-+./:=~@%,!]");
/** Letters, digits and marks of any script (`తెలుగు.md`), which no shell treats as special. */
const LETTER = /[\p{L}\p{N}\p{M}]/u;
/** git's `@{u}` and `HEAD@{1}`: one word for bash and zsh, without `,` or `..` in the braces. */
const REVISION = /^\{(?:[\w:/-]|\.(?!\.))*\}/;
/** Reads `src` from `i` on. */
export class PlainWords {
  i = 0;
  protected words: PlainWord[] = [];

  constructor(
    protected readonly src: string,
    protected readonly shell: PlainShell,
  ) {}

  /** Take the next word. */
  protected word(): void {
    if (this.shell === "posix" || this.shell === "other") this.posixWord();
    else if (this.shell === "powershell") this.powershellWord();
    else this.cmdWord();
  }

  /** True at the end of a word: white space, a separator or a redirect. */
  private atEnd(): boolean {
    const c = this.src[this.i];
    return c === undefined || /[\s;|&<>]/.test(c);
  }

  private push(text: string, glob: boolean): void {
    this.words.push({ text, glob });
  }

  /** An unquoted character that means itself, or a refusal that says what it is. */
  private plain(c: string): string {
    // Characters outside the basic plane come as two halves.
    const whole = String.fromCodePoint(this.src.codePointAt(this.i) as number);
    if (PLAIN.has(c) || LETTER.test(whole)) {
      this.i += whole.length;
      return whole;
    }
    if (c === "$") throw new Refused(EXPANSION);
    if (c === "`") throw new Refused(SUBSTITUTION);
    if (c === "(" || c === ")") refuse("Parentheses outside quotes");
    if (c === "{" || c === "}") refuse("Script blocks and braces outside quotes");
    return refuse(`An unquoted ${c}`);
  }

  private posixWord(): void {
    const { src } = this;
    // A backslash and a line end join two lines, and make no word of their own.
    while (src.startsWith("\\\n", this.i)) this.i += 2;
    if (this.atEnd()) return;
    const start = this.i;
    let text = "";
    let glob = false;
    while (!this.atEnd()) {
      const c = src[this.i] as string;
      if (c === "'") {
        const close = src.indexOf("'", this.i + 1);
        if (close < 0) refuse("A quote that isn't closed");
        text += src.slice(this.i + 1, close);
        this.i = close + 1;
      } else if (c === '"') text += this.posixDoubleQuoted();
      else if (c === "\\") {
        const next = src[this.i + 1];
        if (next === undefined) refuse("A backslash at the end");
        if (next !== "\n") text += next;
        this.i += 2;
      } else if (c === "$") {
        // Only a `$` that ends the word is itself.
        this.i += 1;
        if (src[this.i] === "(") throw new Refused(SUBSTITUTION);
        if (!this.atEnd()) throw new Refused(EXPANSION);
        text += c;
      } else if (c === "*" || c === "?" || c === "[") {
        glob = true;
        text += c;
        this.i += 1;
      } else if (c === "@" && src[this.i + 1] === "{") {
        const revision = REVISION.exec(src.slice(this.i + 1));
        if (!revision) refuse("Script blocks and braces outside quotes");
        text += c + (revision as RegExpExecArray)[0];
        this.i += 1 + (revision as RegExpExecArray)[0].length;
      } else if (c === "^" || (c === "#" && this.i > start)) {
        // zsh may take `^a` for every file but `a`.
        if (this.i === start) glob = true;
        text += c;
        this.i += 1;
      } else if (c === "#") refuse("A comment");
      else if (c === "=" && this.i === start) refuse("A word that starts with =");
      else text += this.plain(c);
    }
    this.push(text, glob);
  }

  /** `"…"` as POSIX reads it: a backslash escapes only `$`, a backtick, `"`, itself and a line end. */
  private posixDoubleQuoted(): string {
    const { src } = this;
    let text = "";
    this.i += 1;
    for (;;) {
      const c = src[this.i];
      if (c === undefined) return refuse("A quote that isn't closed");
      this.i += 1;
      if (c === '"') return text;
      if (c === "`") throw new Refused(SUBSTITUTION);
      if (c === "$" && src[this.i] !== '"') {
        throw new Refused(src[this.i] === "(" ? SUBSTITUTION : EXPANSION);
      }
      const next = src[this.i];
      if (c === "\\" && next !== undefined && '$`"\\\n'.includes(next)) {
        if (next !== "\n") text += next;
        this.i += 1;
      } else text += c;
    }
  }

  /**
   * A PowerShell word. A backslash is itself. A word is either quoted as a whole or has no quotes:
   * `"a"b` is two words, and `-o"x"` one or two by version.
   */
  private powershellWord(): void {
    const { src } = this;
    const first = src[this.i] as string;
    if (first === "'" || first === '"') {
      const text = first === "'" ? this.powershellSingle() : this.powershellDouble();
      if (!this.atEnd()) refuse("Text right after a quoted word");
      if (this.words.length === 0) refuse("A quoted program name");
      this.passed(text);
      this.push(text, false);
      return;
    }
    const start = this.i;
    let text = "";
    let glob = false;
    while (!this.atEnd()) {
      const c = src[this.i] as string;
      if (c === "*" || c === "?" || c === "[") {
        glob = true;
        text += c;
        this.i += 1;
      } else if (c === "\\" || c === "^" || (c === "#" && this.i > start)) {
        text += c;
        this.i += 1;
      } else if ((c === "@" || c === "]") && this.i === start) refuse(`An unquoted ${c}`);
      else if ((c === "'" || c === '"') && /^--[a-z-]+=$/i.test(text)) {
        // `--format="%h %s"` is one word; other mixes depend on the version.
        text += c === "'" ? this.powershellSingle() : this.powershellDouble();
        if (!this.atEnd()) refuse("Text right after a quoted word");
        this.passed(text);
      } else text += this.plain(c);
    }
    // `--%` passes the rest of the line on unread, and `-a.b` is two words.
    if (text.startsWith("--%")) refuse("--%");
    // `+>` is a word there, so a redirect must stand apart.
    if (/[<>]/.test(src[this.i] ?? "")) refuse("A redirect right after a word");
    if (/^-[^-].*[.[]/.test(text)) refuse(`${text} without quotes`);
    if (text.startsWith(",") || text.endsWith(",")) refuse("A list");
    this.push(text, glob);
  }

  /**
   * Windows PowerShell hands a program its words in one line, without escaping: an empty word is
   * lost, a quote in a word splits it, and a backslash at its end joins it with the next.
   */
  private passed(text: string): void {
    if (text === "") refuse("An empty word");
    if (text.includes('"')) refuse('A " inside a word');
    if (/\s/.test(text) && text.endsWith("\\")) refuse("A quoted word that ends in a backslash");
  }

  /** `'…'`, where `''` is a quote. */
  private powershellSingle(): string {
    let text = "";
    for (;;) {
      const close = this.src.indexOf("'", this.i + 1);
      if (close < 0) return refuse("A quote that isn't closed");
      text += this.src.slice(this.i + 1, close);
      this.i = close + 1;
      if (this.src[this.i] !== "'") return text;
      text += "'";
    }
  }

  private powershellDouble(): string {
    const close = this.src.indexOf('"', this.i + 1);
    if (close < 0) return refuse("A quote that isn't closed");
    const text = this.src.slice(this.i + 1, close);
    if (text.includes("`")) refuse("A backtick");
    if (/\$(?!$)/.test(text)) {
      throw new Refused(text.includes("$(") ? SUBSTITUTION : EXPANSION);
    }
    this.i = close + 1;
    return text;
  }

  /** A cmd word: only `"` quotes, and the program splits the line by its own rules. */
  private cmdWord(): void {
    const { src } = this;
    let text = "";
    let glob = false;
    while (!this.atEnd() || src[this.i] === ";") {
      const c = src[this.i] as string;
      if (c === '"') {
        const close = src.indexOf('"', this.i + 1);
        const inside = src.slice(this.i + 1, close);
        if (close < 0 || inside.includes("\n")) refuse("A quote that isn't closed");
        if (inside === "" || src[close + 1] === '"' || /\\$/.test(text + inside)) {
          refuse('A " that a program may read as text');
        }
        text += inside;
        this.i = close + 1;
      } else if (c === "'" || c === "\\" || c === "#" || c === ";" || c === "$") {
        text += c;
        this.i += 1;
      } else if (c === "*" || c === "?" || c === "[") {
        glob = true;
        text += c;
        this.i += 1;
      } else if (c === "{" || c === "}") {
        text += c;
        this.i += 1;
      } else text += this.plain(c);
      if (text.endsWith("\\") && src[this.i] === '"') refuse('A " that a program may read as text');
    }
    // After `=` or a quote, a digit in front of a redirect is its stream, not text.
    if (/\d$/.test(text) && /[<>]/.test(src[this.i] ?? "")) refuse("This redirect");
    // cmd ends the program's name at `,`, `;`, `=` and `/`, and `@` hides the command.
    if (this.words.length === 0 && !/^[\w.:\\+-]+$/.test(text)) refuse(`${text} as a program`);
    this.push(text, glob);
  }
}
