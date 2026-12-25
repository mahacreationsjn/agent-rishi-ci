import {
  EXPANSION,
  type PlainShell,
  type PlainWord,
  PlainWords,
  Refused,
  refuse,
} from "./plain-words";
import type { ShellDialect } from "./shell-builder";

/**
 * Plain command lines, for the read-only allowlist (`./read-only`): simple commands joined by `;`,
 * `&&`, `||`, `|` or a new line, made of words whose every character is understood. One pass finds
 * the words, the separators and the redirects as the shell that runs the line does, so none of
 * them can hide in what another pass took for quoted text. Whatever the shell would expand, group
 * or run (`$x`, `$(…)`, `{a,b}`, `(…)`, script blocks, here-documents), and whatever isn't known to
 * be plain, refuses the whole line: an allowlist must never guess.
 *
 * The risk classifier has its own reader (`./shell`), which goes on where this one stops.
 */

export type { PlainShell } from "./plain-words";

export type PlainLine =
  | { commands: PlainWord[][]; refused?: undefined }
  | { refused: string; commands?: undefined };

/**
 * The shells that may run a command: the one given, else any the platform's agents start, and a
 * line is plain only when it is in all of them. On Windows that is Git Bash, PowerShell or cmd;
 * elsewhere a POSIX shell, or the user's own (`$SHELL`) when that is another kind.
 */
export function readings(
  shell: ShellDialect,
  platform: NodeJS.Platform,
  own: string | undefined = process.env.SHELL,
): PlainShell[] {
  if (shell !== "auto") return [shell];
  if (platform === "win32") return ["posix", "powershell", "cmd"];
  const name =
    own
      ?.split(/[\\/]/)
      .pop()
      ?.replace(/\.exe$/i, "") || "sh";
  if (name === "pwsh" || name === "powershell") return ["posix", "powershell"];
  return /^(sh|bash|zsh|dash|ash|ksh|ksh93|mksh)$/.test(name) ? ["posix"] : ["posix", "other"];
}

const WRITES = "Writing files is not allowed in a read-only session";

/** Control characters (a tab and line ends are read on their own). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is refused
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** Quotes and dashes PowerShell takes for `'`, `"` and `-`. */
const PS_TYPOGRAPHIC = /[\u2018-\u201e\u2013-\u2015]/;
/** The output streams a redirect may name in front of it. */
const STREAM = /^[0-9]$/;
/** A `%NAME%` cmd may expand. `%h %s`, with a space between, is no variable. */
const CMD_VARIABLE = /%[^%\s]+%/;

/** Where output may be thrown away, by shell: the name means a file in the others. */
const NULL_DEVICE: Record<PlainShell, RegExp> = {
  posix: /^\/dev\/null$/,
  other: /^\/dev\/null$/,
  powershell: /^\$null$/i,
  cmd: /^nul$/i,
};

/** Read `line` as `shell` does. */
export function parsePlainLine(line: string, shell: PlainShell): PlainLine {
  try {
    return { commands: new PlainReader(line, shell).read() };
  } catch (error) {
    if (error instanceof Refused) return { refused: error.message };
    throw error;
  }
}

class PlainReader extends PlainWords {
  private readonly commands: PlainWord[][] = [];
  /** The last separator needs a command after it (`&&`, `||`, `|`). */
  private expects = false;

  constructor(line: string, shell: PlainShell) {
    // PowerShell and cmd end a line at CR LF; for bash the CR is part of the last word.
    super(shell === "posix" || shell === "other" ? line : line.replace(/\r\n/g, "\n"), shell);
  }

  read(): PlainWord[][] {
    const { src, shell } = this;
    if (src.includes("\r")) refuse("A carriage return");
    if (CONTROL.test(src)) refuse("A control character");
    if (shell === "powershell" && PS_TYPOGRAPHIC.test(src)) {
      refuse("A typographic quote or dash, which PowerShell reads as a plain one,");
    }
    // fish reads a backslash in single quotes, `^` and `%` in its own way.
    if (shell === "other" && /[\\^%]/.test(src)) refuse("A backslash, ^ or %");
    if (shell === "cmd" && CMD_VARIABLE.test(src)) throw new Refused(EXPANSION);
    while (this.i < src.length) {
      const c = src[this.i] as string;
      if (c === " " || c === "\t") this.i += 1;
      else if (!this.separator(c) && !this.redirect(c)) {
        const start = this.i;
        this.word();
        if (this.i === start) refuse("An unusual space");
      }
    }
    this.end(false);
    if (this.expects) refuse("A line that ends in &&, || or |");
    return this.commands;
  }

  /** Close the command read so far. `needed`: the separator joins two commands. */
  private end(needed: boolean): void {
    if (this.words.length > 0) {
      this.commands.push(this.words);
      this.words = [];
      this.expects = needed;
    } else if (needed) refuse("A separator without a command before it");
  }

  private separator(c: string): boolean {
    const two = this.src.slice(this.i, this.i + 2);
    if (c === "\n") {
      // After `&&` the command goes on in the next line.
      if (this.words.length > 0) this.end(false);
      this.i += 1;
      return true;
    }
    if (two === "&&" || two === "||") {
      this.end(true);
      this.i += 2;
      return true;
    }
    if (c === "|") {
      if (two === "|&") refuse("|&");
      this.end(true);
      this.i += 1;
      return true;
    }
    // A job in the background, bash's redirect of both streams (`&>`, where dash ends the command
    // at the `&`), or PowerShell's call of what is named next.
    if (c === "&") refuse("An unquoted &");
    if (c === ";" && this.shell !== "cmd") {
      if (this.words.length === 0) refuse("; without a command before it");
      this.end(false);
      this.i += 1;
      return true;
    }
    return false;
  }

  /** A redirect, when one starts here: only to the null device, another stream, or from a file. */
  private redirect(c: string): boolean {
    const { src, shell } = this;
    let at = this.i;
    if (c === "*" && src[at + 1] === ">" && shell === "powershell") at += 1;
    else if (STREAM.test(c) && /[<>]/.test(src[at + 1] ?? "")) at += 1;
    const sign = src[at];
    if (sign !== "<" && sign !== ">") return false;
    if (sign === "<") {
      // Reading a file as the input. Not `<<`, `<(`, `<>` or `<&`; PowerShell has no `<`.
      if (shell === "powershell" || at !== this.i || /[<>(&]/.test(src[at + 1] ?? "")) {
        refuse("This redirect");
      }
      this.i = at + 1;
      this.target();
      return true;
    }
    const joined = /^>&[12](?=[\s;|&)]|$)/.exec(src.slice(at));
    if (joined) {
      this.i = at + joined[0].length;
      return true;
    }
    at += src[at + 1] === ">" ? 2 : 1;
    if (/[>|&(<]/.test(src[at] ?? "")) throw new Refused(WRITES);
    this.i = at;
    const start = this.skipBlanks();
    if (shell === "powershell") {
      // `$null` is the one variable that is read, and only as a whole target.
      const name = /^\$null(?=[\s;|]|$)/i.exec(src.slice(start));
      if (!name) throw new Refused(WRITES);
      this.i = start + name[0].length;
      return true;
    }
    if (!NULL_DEVICE[shell].test(this.target().text)) throw new Refused(WRITES);
    return true;
  }

  /** The word a redirect names. */
  private target(): PlainWord {
    this.skipBlanks();
    const before = this.words.length;
    if (this.i < this.src.length && !/[\n;|&<>]/.test(this.src[this.i] as string)) this.word();
    const word = this.words.length > before ? this.words.pop() : undefined;
    if (!word || word.glob) return refuse("A redirect without a plain file name");
    return word;
  }

  private skipBlanks(): number {
    while (this.src[this.i] === " " || this.src[this.i] === "\t") this.i += 1;
    return this.i;
  }
}
