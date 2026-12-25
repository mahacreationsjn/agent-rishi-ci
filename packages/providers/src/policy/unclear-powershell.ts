import { CONTROL, Invalid, NEVER_CLOSED, refused, unclear } from "./unclear-lines";

/** Characters PowerShell reads as `'` and as `"`, as `-`, and as spaces. */
const PS_SINGLE = /[\u2018-\u201b]/;
const PS_DOUBLE = /[\u201c-\u201e]/;
const PS_DASH = /[\u2013-\u2015]/;
const PS_SPACE = /[\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;

/** Words that go on with the statement a block is part of. */
const AFTER_BLOCK = /^(?:else|elseif|catch|finally|while|until)/i;

/** Walks a line as PowerShell reads it (`./unclear`). */
export class PowerShellWalk {
  private i = 0;

  constructor(private readonly src: string) {
    if (CONTROL.test(src)) unclear("a control character");
  }

  walk(): void {
    try {
      this.list(false);
    } catch (error) {
      if (!(error instanceof Invalid)) throw error;
    }
  }

  /** Walk to the end, or to the `)` of a `$(…)`. */
  private list(nested: boolean): void {
    const { src } = this;
    let start = true;
    // True where a statement may start, so a `,` there is an operator of its own.
    let statement = true;
    let depth = 0;
    while (this.i < src.length) {
      const c = src[this.i] as string;
      const two = src.slice(this.i, this.i + 2);
      const begins: boolean = start;
      const opens: boolean = statement;
      start = false;
      if (!/[ \t]/.test(c)) statement = /[;|&({\r\n]/.test(c);
      if (c === "," && opens) unclear("a list in front of a command");
      if (two === "${") {
        const end = src.indexOf("}", this.i);
        this.i = end < 0 ? src.length : end + 1;
        continue;
      }
      if (/[\s;|&]/.test(c) && !PS_SPACE.test(c)) {
        start = true;
        this.i += 1;
      } else if (c === "(" || c === "{" || c === ",") {
        if (c === "(") depth += 1;
        start = true;
        this.i += 1;
      } else if (c === ")" || c === "}") {
        this.i += 1;
        // `}` ends a statement, so a word right after it is a command of its own.
        const after =
          c === "}" ? /^[A-Za-z]+/.exec(src.slice(this.i, this.i + 12))?.[0] : undefined;
        if (after && !AFTER_BLOCK.test(after)) unclear("a word right after a block");
        if (c === ")" && depth-- === 0 && nested) return;
      } else if (two === "<#") {
        const end = src.indexOf("#>", this.i + 2);
        if (end < 0) unclear("a comment that is never closed");
        this.i = end + 2;
        start = true;
      } else if (c === "#" && begins) {
        const end = src.slice(this.i).search(/[\r\n]/);
        this.i = end < 0 ? src.length : this.i + end;
        start = true;
      } else if (c === "`") {
        const next = src[this.i + 1] ?? "";
        // Before the end of a line it only joins the next one.
        if (/[\r\n]/.test(next)) {
          start = begins;
          statement = opens;
        } else if (begins && (/[ \t]/.test(next) || PS_SPACE.test(next))) {
          unclear("an escaped space before a word");
        }
        this.i += 2;
      } else if (begins && /^@['"][ \t]*(\r?\n|$)/.test(src.slice(this.i, this.i + 40))) {
        this.hereString(src[this.i + 1] as string);
      } else if (c === "'") this.single();
      else if (c === '"') this.double();
      else if (c === "<") throw new Invalid();
      else if (begins && src.startsWith("--%", this.i)) unclear("--%");
      else if (PS_SINGLE.test(c) || PS_DOUBLE.test(c)) unclear("a typographic quote");
      else if (PS_DASH.test(c) && begins) unclear("a typographic dash");
      else if (PS_SPACE.test(c)) unclear("an unusual space");
      else this.i += 1;
    }
  }

  private single(): void {
    const { src } = this;
    this.i += 1;
    for (; this.i < src.length; this.i += 1) {
      const c = src[this.i] as string;
      if (PS_SINGLE.test(c)) unclear("a typographic quote inside quotes");
      if (c !== "'") continue;
      this.i += 1;
      if (src[this.i] !== "'") return;
    }
    refused(NEVER_CLOSED);
  }

  private double(): void {
    const { src } = this;
    this.i += 1;
    while (this.i < src.length) {
      const c = src[this.i] as string;
      if (PS_DOUBLE.test(c)) unclear("a typographic quote inside quotes");
      if (c === "`") this.i += 2;
      else if (c === "$" && src[this.i + 1] === "(") {
        this.i += 2;
        this.list(true);
      } else if (c === '"') {
        this.i += 1;
        if (src[this.i] !== '"') return;
        this.i += 1;
      } else this.i += 1;
    }
    refused(NEVER_CLOSED);
  }

  private hereString(quote: string): void {
    const close = new RegExp(`\\n${quote}@`, "g");
    close.lastIndex = this.i;
    const end = close.exec(this.src);
    if (!end) throw unclear("a here-string that never ends");
    this.i = end.index + end[0].length;
  }
}
