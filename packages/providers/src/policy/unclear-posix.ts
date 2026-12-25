import { CONTROL, NEVER_CLOSED, refused, unclear } from "./unclear-lines";

/** Words after which another command starts (`then rm x`), so the next word names a program. */
const LEADS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "time", "{"]);
/** A variable set in front of a command (`X=1 cmd`), which still comes next. */
const ASSIGNS = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/;
/** A heredoc's delimiter: a plain word, quoted as a whole or not. */
const DELIMITER = /^(-?)[ \t]*(?:'([^'\n]+)'|"([^"\\$`\n]+)"|\\?([\w.+-]+))(?=[\s;|&)]|$)/;
/** `{1..5}`, `{01..10..2}`. */
const NUMBERS = /^-?\d+\.\.-?\d+(\.\.-?\d+)?$/;
/** `{a,b/c}`: parts of names, none of which leaves the folder the word is in. */
const NAMES = /^(?!(?:.*,)?[/~])(?!.*\.\.)[\w.@%+=:/,-]*,[\w.@%+=:/,-]*$/;

/** Walks a line as a POSIX shell reads it (`./unclear`). */
export class PosixWalk {
  private i = 0;
  private pending: { end: string; strip: boolean }[] = [];
  /** Heredocs in the whole line, and whether one belongs to a group (`{ …; } <<EOF`). */
  private heredocs = 0;
  private grouped = false;

  constructor(private readonly src: string) {
    if (CONTROL.test(src)) unclear("a control character");
    if (/\r(?!\n?$)/.test(src)) unclear("a carriage return");
  }

  /** Walk commands until `closer` or the end. */
  list(closer: ")" | "`" | undefined): void {
    const { src } = this;
    // The word being read, without its quotes, and whether it holds one.
    let word = "";
    let start = this.i;
    let inWord = false;
    let quoted = false;
    // True while the next word still names the program.
    let program = true;
    let last = "";
    const endWord = () => {
      if (!inWord) return;
      if (!LEADS.has(word) && !ASSIGNS.test(word)) program = false;
      last = quoted ? "" : word;
      word = "";
      inWord = false;
      quoted = false;
    };
    const endCommand = () => {
      endWord();
      program = true;
      last = "";
    };
    const add = (text: string) => {
      if (!inWord) start = this.i;
      inWord = true;
      word += text;
    };
    while (this.i < src.length) {
      const c = src[this.i] as string;
      const next = src[this.i + 1];
      if (c === closer) {
        this.i += 1;
        return;
      }
      if (c === "\n") {
        endCommand();
        this.i += 1;
        this.bodies();
      } else if (/\s/.test(c)) {
        endWord();
        this.i += 1;
      } else if (c === "#" && !inWord) {
        const end = src.indexOf("\n", this.i);
        this.i = end < 0 ? src.length : end;
      } else if (c === ";" || c === "|" || c === "&") {
        if (c === "&" && next === ">") {
          // bash's redirect of both streams. dash ends the command at the `&`, and runs what
          // follows the file.
          const rest = src.slice(this.i + 2, this.i + 400);
          if (/^>?[ \t]*[^\s;|&()<>]+[ \t]+[^\s;|&()<>]/.test(rest)) unclear("words after &> file");
          endWord();
          this.i += 1;
        } else {
          endCommand();
          this.i += 1;
        }
      } else if (c === "'") {
        add("");
        quoted = true;
        this.i = this.after("'", this.i + 1);
      } else if (c === '"') {
        add("");
        quoted = true;
        this.double();
      } else if (c === "\\") {
        // A backslash before the end of a line joins it with the next.
        if (next !== "\n") {
          add(next ?? "\\");
          quoted = true;
        }
        this.i += 2;
      } else if (c === "$") {
        add("$");
        quoted = true;
        this.dollar();
      } else if (c === "`") {
        add("`");
        quoted = true;
        this.i += 1;
        this.nested("`");
      } else if (c === "<" || c === ">") {
        if (next === "(" && program && !inWord) unclear("a file made from a command as a program");
        this.redirect(c, inWord && !quoted ? word : "", inWord ? "" : last);
        endWord();
      } else if (c === "(") {
        this.open(word, inWord, quoted);
        if (!inWord) program = true;
        inWord = true;
      } else if (
        c === "{" &&
        !(inWord === false && /^\{(\s|$)/.test(src.slice(this.i, this.i + 2)))
      ) {
        const names = program && !inWord;
        add("{");
        this.braces(names, start);
      } else {
        // `*m x` runs whatever file of the folder it names first.
        if (program && /[*?]/.test(c) && !ASSIGNS.test(word)) this.patternName(start, inWord);
        add(c);
        this.i += 1;
      }
    }
    if (closer) refused(closer === ")" ? "a parenthesis that is never closed" : NEVER_CLOSED);
    if (this.pending.length > 0) unclear("a here-document that never ends");
    if (this.grouped && this.heredocs > 1) unclear("here-documents for groups of commands");
  }

  /** A pattern where a program is named, unless the word is a `case` pattern (`*.ts)`). */
  private patternName(start: number, inWord: boolean): void {
    const word =
      /^[^\s;&|<>()]*/.exec(this.src.slice(inWord ? start : this.i, this.i + 200))?.[0] ?? "";
    const next = this.src[(inWord ? start : this.i) + word.length];
    // PowerShell's `? { … }`, in a line that may be Bash's.
    if (word === "?") return;
    if (next !== ")" && next !== "|") unclear("a pattern in place of a program's name");
  }

  private nested(closer: ")" | "`"): void {
    const { pending } = this;
    this.pending = [];
    this.list(closer);
    this.pending = pending;
  }

  /** Where the text after the next `quote` starts, from `from` on. */
  private after(quote: string, from: number): number {
    const close = this.src.indexOf(quote, from);
    if (close < 0) refused(NEVER_CLOSED);
    return close + 1;
  }

  private double(): void {
    const { src } = this;
    this.i += 1;
    while (this.i < src.length) {
      const c = src[this.i] as string;
      if (c === '"') {
        this.i += 1;
        return;
      }
      if (c === "\\") this.i += 2;
      else if (c === "$") this.dollar(true);
      else if (c === "`") {
        this.i += 1;
        this.nested("`");
      } else this.i += 1;
    }
    refused(NEVER_CLOSED);
  }

  /** What a `$` starts: `$(…)`, `$((…))`, `${…}`, `$'…'`, or a plain variable. */
  private dollar(inQuotes = false): void {
    const { src } = this;
    const rest = src.slice(this.i + 1, this.i + 3);
    if (rest === "((") {
      const end = src.indexOf("))", this.i);
      const text = src.slice(this.i + 3, end);
      if (end < 0 || /<<|['"`\\]|\$\(|\s#|\n/.test(text)) unclear("arithmetic it can't follow");
      this.i = end + 2;
    } else if (rest[0] === "(") {
      this.i += 2;
      this.nested(")");
    } else if (rest[0] === "{") {
      this.i += 2;
      this.parameter(inQuotes);
    } else if (rest[0] === "'" && !inQuotes) {
      let j = this.i + 2;
      while (j < src.length && src[j] !== "'") j += src[j] === "\\" ? 2 : 1;
      if (j >= src.length) refused(NEVER_CLOSED);
      this.i = j + 1;
    } else if (rest[0] === "[") unclear("$[…]");
    else this.i += 1;
  }

  /** `${…}`, up to the `}` that ends it. */
  private parameter(inQuotes: boolean): void {
    const { src } = this;
    while (this.i < src.length) {
      const c = src[this.i] as string;
      if (c === "}") {
        this.i += 1;
        return;
      }
      if (c === "\\") this.i += 2;
      else if (c === "$") this.dollar(inQuotes);
      else if (c === "'" && !inQuotes) this.i = this.after("'", this.i + 1);
      else if (c === '"') this.double();
      else if (c === "`") {
        this.i += 1;
        this.nested("`");
      } else {
        // The classifier's lexer reads these as if they stood outside the braces.
        const comment = c === "#" && /\s/.test(src[this.i - 1] ?? "");
        if (!inQuotes && (comment || /[<>()\n]/.test(c))) unclear("an expansion it can't follow");
        this.i += 1;
      }
    }
    unclear("an expansion that is never closed");
  }

  /** A redirect after `word`, which touches it, or after the word `last`. */
  private redirect(c: string, word: string, last: string): void {
    const { src } = this;
    const two = src.slice(this.i, this.i + 2);
    if (word === "*") unclear("a pattern right before a redirect");
    if (/^\{\w+\}$/.test(word)) unclear("a named file descriptor");
    if (two === "<<" && src[this.i + 2] !== "<") {
      const given = DELIMITER.exec(src.slice(this.i + 2, this.i + 200));
      if (!given) throw unclear("a here-document it can't follow");
      this.pending.push({
        end: (given[2] ?? given[3] ?? given[4]) as string,
        strip: given[1] === "-",
      });
      this.heredocs += 1;
      if (last === "}" || last === "done" || last === "fi" || last === "esac") this.grouped = true;
      this.i += 2 + given[0].length;
      return;
    }
    if (two === "<(" || two === ">(") {
      this.i += 2;
      this.nested(")");
      return;
    }
    const copy = /^[<>]&(\d+|-)(?![\s;|&)<>]|$)/.test(src.slice(this.i, this.i + 24));
    if (copy) unclear("a redirect to a name that starts with a number");
    this.i += two === ">&" || two === "<&" ? 2 : c === "<" && two === "<<" ? 3 : 1;
  }

  /** A `(`: a subshell, a function's `()`, an array, or a pattern (`!(x)`). */
  private open(word: string, inWord: boolean, quoted: boolean): void {
    const { src } = this;
    this.i += 1;
    if (!inWord) {
      if (src[this.i] === "(") {
        // `((i++))`: arithmetic as a command.
        const end = src.indexOf("))", this.i);
        if (end < 0 || /<<|['"`\\#]|\$\(|\n/.test(src.slice(this.i, end))) {
          unclear("arithmetic it can't follow");
        }
        this.i = end + 2;
        return;
      }
      this.nested(")");
      return;
    }
    if (!quoted && ASSIGNS.test(word) && word.endsWith("=")) {
      this.nested(")");
      return;
    }
    if (src[this.i] === ")" && /^[\w-]+$/.test(word) && !quoted) {
      this.i += 1;
      return;
    }
    // `!(x)` is a pattern; after a letter bash takes it for a mistake.
    if (/[?*+@!]$/.test(word) || quoted) unclear("a parenthesis in the middle of a word");
    refused("a parenthesis in the middle of a word");
  }

  /** An unquoted `{` in a word: `{}` and `@{1}` are text, `{a,b}` and `{1..3}` make words. */
  private braces(program: boolean, start: number): void {
    const { src } = this;
    this.i += 1;
    const rest = src.slice(this.i, this.i + 2_000);
    const end = rest.search(/[\s;|&<>()]/);
    const word = end < 0 ? rest : rest.slice(0, end);
    if (!/,|\.\./.test(word) || !word.includes("}")) return;
    if (/["'\\]/.test(word.slice(0, word.lastIndexOf("}"))))
      unclear("braces that make other words");
    const close = word.indexOf("}");
    const group = word.slice(0, close);
    if (!/,|\.\./.test(group)) return;
    const before = src.slice(start, this.i - 1);
    // A number range can only make names with numbers in them.
    const tame = NUMBERS.test(group) || (NAMES.test(group) && !/\.\.$/.test(before));
    if (program || !tame) unclear("braces that make other words");
    this.i += close + 1;
  }

  /** Skip the bodies of the here-documents opened on the line that just ended. */
  private bodies(): void {
    const { src } = this;
    for (const { end, strip } of this.pending.splice(0)) {
      let found = false;
      while (this.i < src.length && !found) {
        const nl = src.indexOf("\n", this.i);
        const line = src.slice(this.i, nl < 0 ? src.length : nl);
        found = (strip ? line.replace(/^\t+/, "") : line) === end;
        this.i = nl < 0 ? src.length : nl + 1;
      }
      if (!found) unclear("a here-document that never ends");
    }
  }
}
