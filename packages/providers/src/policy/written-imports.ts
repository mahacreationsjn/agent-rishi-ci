import { interpreter } from "./inline-code";

/**
 * Module names in text that code only writes (§11.2). An agent often writes a source file with a
 * script (`open('a.test.js', 'w').write('import { x } from "../src/x.js"')`). The name belongs to
 * the file being written and is resolved from there, so it isn't a file the script opens, and
 * judging it from the worktree's top folder would ask about a folder nothing touches.
 *
 * Only a relative name in the place of a module's name is left out, and only where the
 * interpreter can't load it itself: in Python, which has no such syntax, and inside a string of
 * Node's code. When that isn't certain (text run as code or as a command, a string the scan can't
 * follow), the code stays as it is and every literal in it is judged.
 */

/** `from "../x"`, `import "../x"`, `require("../x")`, `vi.mock("../x")`; the quotes may be escaped. */
const MODULE_NAME =
  /\b(from\s*|import\s*|require\s*\(\s*|(?:vi|jest)\.\w+\s*\(\s*)(\\?["'])(\.\.?\/[\w@./-]*)\2/g;
/** A source file's name, or one without an extension: never data such as a database or JSON. */
const SOURCE = /\/(?:[\w@-]+|[\w@.-]+\.(?:[cm]?[jt]sx?|s?css|vue|svelte))$/;
/** Code that runs text as code or as a command, or loads a file it has just written. */
const RUNS_TEXT =
  /\b(eval|exec\w*|spawn\w*|fork|system|popen\w*|subprocess|check_\w+|compile\w*|Function|vm|Worker|runpy|importlib|__import__|pty|Bun|Deno|child_process)\b|\bimport\s*\(|data:/;
/** Python code that gives one of the calls in `MODULE_NAME` a meaning of its own. */
const OWN_CALL =
  /\b(?:require|vi|jest)\s*(?:=|,|:)|\b(?:def|class|as|import|for)\s+(?:require|vi|jest)\b/;
const NODE = new Set(["node", "tsx", "ts-node", "bun", "deno"]);

/**
 * Where the strings of JavaScript `code` are, as [start, end] pairs, or undefined when the scan
 * can't be sure: a regular expression or a division (a quote in one would shift every string after
 * it), a template that fills something in, or a string that doesn't end.
 */
function jsStrings(code: string): [number, number][] | undefined {
  const out: [number, number][] = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i] as string;
    if (c === "/") {
      const close = code[i + 1] === "/" ? "\n" : code[i + 1] === "*" ? "*/" : undefined;
      if (!close) return undefined;
      const end = code.indexOf(close, i + 2);
      if (end < 0) return close === "\n" ? out : undefined;
      i = end + close.length - 1;
    } else if (c === '"' || c === "'" || c === "`") {
      const start = i + 1;
      for (i = start; code[i] !== c; i++) {
        if (i >= code.length || (c !== "`" && code[i] === "\n")) return undefined;
        if (c === "`" && code[i] === "$" && code[i + 1] === "{") return undefined;
        if (code[i] === "\\") i++;
      }
      out.push([start, i]);
    }
  }
  return out;
}

/**
 * `code` (run by `bin`) without the module names it only writes. `guarded`: names that stay and
 * are judged whatever they are for, such as a credential file's.
 */
export function withoutWrittenImports(
  code: string,
  bin: string,
  guarded: (name: string) => boolean,
): string {
  const name = interpreter(bin) ?? "";
  const python = name === "python" && !OWN_CALL.test(code);
  if ((!python && !NODE.has(name)) || RUNS_TEXT.test(code)) return code;
  const strings = python ? undefined : jsStrings(code);
  if (!python && !strings) return code;
  return code.replace(
    MODULE_NAME,
    (whole, before: string, quote: string, path: string, at: number) => {
      const end = at + whole.length;
      const inText = python || strings?.some(([from, to]) => from <= at && end <= to);
      return !inText || !SOURCE.test(path) || guarded(path) ? whole : `${before}${quote}${quote}`;
    },
  );
}
