/**
 * What a `sed` script does beside printing (§11.2): the files its `w` commands write, and the
 * commands GNU sed runs for `e` and for the `e` flag of a substitution. The script is read command
 * by command, so `w` or `e` inside a pattern or a replacement is only text.
 */
export interface SedScript {
  /** Files written: `w file`, `W file`, `s/a/b/w file`. */
  writes: string[];
  /** Command lines run: `e cmd`. */
  runs: string[];
  /** What a substitution with the `e` flag makes, which it then runs. */
  results: string[];
  /** The script holds something this reader doesn't know, so there may be more. */
  unknown: boolean;
}

export function readSed(script: string): SedScript {
  const out: SedScript = { writes: [], runs: [], results: [], unknown: false };
  let i = 0;
  /** The text up to the next unescaped `delimiter`, moving past it; undefined when there is none. */
  const until = (delimiter: string): string | undefined => {
    const from = i;
    for (; i < script.length; i += 1) {
      if (script[i] === "\\") i += 1;
      else if (script[i] === delimiter) return script.slice(from, i++);
    }
    return undefined;
  };
  /** The rest of the line, where a file name, a command or a text ends. */
  const line = (): string => {
    const end = script.indexOf("\n", i);
    const text = script.slice(i, end < 0 ? script.length : end);
    i = end < 0 ? script.length : end + 1;
    return text.trim();
  };
  const address = (): boolean => {
    const simple = /^(?:\d+(?:~\d+)?|\$|[+~]\d+)/.exec(script.slice(i, i + 24));
    if (simple) {
      i += simple[0].length;
      return true;
    }
    if (script[i] !== "/" && script[i] !== "\\") return true;
    if (script[i] === "\\") i += 1;
    const delimiter = script[i] as string;
    i += 1;
    if (until(delimiter) === undefined) return false;
    while (script[i] === "I" || script[i] === "M") i += 1;
    return true;
  };
  const skip = (blanks: RegExp) => {
    while (i < script.length && blanks.test(script[i] as string)) i += 1;
  };
  for (;;) {
    skip(/[\s;{}]/);
    if (i >= script.length) return out;
    if (!address()) break;
    skip(/\s/);
    if (script[i] === ",") {
      i += 1;
      skip(/\s/);
      if (!address()) break;
    }
    skip(/[\s!]/);
    const command = script[i] ?? "";
    i += 1;
    if (command === "s" || command === "y") {
      const delimiter = script[i] ?? "";
      i += 1;
      const pattern = delimiter ? until(delimiter) : undefined;
      const text = pattern === undefined ? undefined : until(delimiter);
      if (text === undefined) break;
      const flags = /^[gpiIeMm\d]*/.exec(script.slice(i, i + 24))?.[0] ?? "";
      i += flags.length;
      if (flags.includes("e")) out.results.push(text);
      if (script[i] === "w") {
        i += 1;
        out.writes.push(line());
      }
    } else if (command === "w" || command === "W") out.writes.push(line());
    else if (command === "e") out.runs.push(line());
    else if (command === "r" || command === "R" || command === "#") line();
    else if (command === "a" || command === "i" || command === "c") {
      // A text goes on after a line that ends in a backslash.
      while (line().endsWith("\\") && i < script.length);
    } else if (command === "b" || command === "t" || command === "T" || command === ":") {
      skip(/[^;\n}]/);
    } else if (/^[pPdDgGhHnNxlLqQ=zF]$/.test(command)) skip(/[\s\d]/);
    else if (command !== "}" && command !== "") break;
  }
  return { ...out, unknown: true };
}
