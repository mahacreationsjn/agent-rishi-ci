import type { InlineScript } from "./inline-scripts";
import { readSed } from "./sed";
import { decodeAnsiC } from "./shell-escapes";
import { sedScripts, sqliteCommands } from "./write-tools";

/**
 * Commands that a program of another language runs (`./tool-scripts`): awk's `system()` and pipes,
 * GNU sed's `e`, sqlite3's `.shell`.
 */

/** A command line given as one string. `dynamic`: parts of it are only known when it runs. */
const line = (text: string, dynamic = false): InlineScript => ({ text, dialect: "posix", dynamic });

/** awk's `system("…")`, `print | "…"` and `"…" | getline`, with the command as one string. */
const AWK_RUNS = [
  /\bsystem\s*\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g,
  /\|&?\s*"((?:[^"\\]|\\.)*)"/g,
  /"((?:[^"\\]|\\.)*)"\s*\|&?\s*getline\b/g,
];

export function awkScripts(args: string[]): InlineScript[] {
  const out: InlineScript[] = [];
  for (const program of args) {
    let found = 0;
    for (const pattern of AWK_RUNS) {
      for (const match of program.matchAll(pattern)) {
        found += 1;
        out.push(line(decodeAnsiC(match[1] as string)));
      }
    }
    // A command built from the input (`system("rm " $1)`) is only known when it runs.
    const calls = program.match(/\bsystem\s*\(/g)?.length ?? 0;
    if (calls > found) out.push(line(/\bsystem\s*\(\s*"([^"]*)"/.exec(program)?.[1] ?? "", true));
    // So is one in a variable: `c = "rm x"; print | c`, `c | getline`. Any string may be it.
    const code = program
      .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      .replace(/(?<=[~(,!&|{;\s]|^)\/(?![\s/])(?:[^/\\\n]|\\.)*\//g, "//");
    if (
      /(?<!\|)\|(?!\|)&?\s*[A-Za-z_(]/.test(code.replace(/\|&?\s*getline\b/g, " ")) ||
      /[\w)\]]\s*\|&?\s*getline\b/.test(code)
    ) {
      const strings = [...program.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
        decodeAnsiC(m[1] as string),
      );
      out.push(
        line("", true),
        ...strings.filter((text) => /\S\s+\S/.test(text)).map((text) => line(text)),
      );
    }
  }
  return out;
}

/** GNU sed's `e` runs the text after it, and the `e` flag of a substitution its result. */
export const sedRuns = (args: string[]): InlineScript[] =>
  sedScripts(args)
    .map(readSed)
    .flatMap(({ runs, results }) => [
      ...runs.map((text) => line(text)),
      ...results.map((text) => line(text, true)),
    ]);

/** `sqlite3`'s `.shell` and `.system` commands, and what `.output` pipes into. */
export const sqliteRuns = (args: string[]): InlineScript[] =>
  sqliteCommands(args).flatMap((text) => {
    const run = /^\s*\.(?:sh\w*|sy\w*)\s+(.+)$/s.exec(text)?.[1];
    const pipe = /^\s*\.(?:o\w*)\s+["']?\|(.+?)["']?$/s.exec(text)?.[1];
    return [run, pipe].filter((t): t is string => t !== undefined).map((t) => line(t));
  });
