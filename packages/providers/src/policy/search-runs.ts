/**
 * Reading the commands that run another command on a list of files (§11.2): `find … -exec`,
 * `fd -x` and `xargs`. `./deletes` judges the deletes among them, `./tool-scripts` everything else
 * they run.
 */

/** `xargs` short options that take a value, GNU's and BSD's (`-n 1`, `-n1`, `-0n 1`). */
const XARGS_SHORT = "adEILnPsJRS";
/** Its long options that take the next word as their value. */
const XARGS_VALUED = [
  "--arg-file",
  "--delimiter",
  "--max-args",
  "--max-chars",
  "--max-procs",
  "--process-slot-var",
];

/** A folder or a list that is only known when the command runs. */
export const UNREADABLE = "\0a list it reads";

/** `find`'s actions that run a command on what it finds. */
const FIND_RUNS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
/** `fd`'s options that run a command on what it finds: the words after them, up to `;`. */
const FD_RUNS = new Set(["--exec", "--exec-batch"]);
/** `fd`'s options whose value is a folder it searches. */
const FD_ROOTS = new Set(["--search-path", "--base-directory"]);
/** `fd`'s other long options that take the next word as their value. */
const FD_VALUED = new Set([
  "--extension",
  "--type",
  "--max-depth",
  "--maxdepth",
  "--min-depth",
  "--exact-depth",
  "--exclude",
  "--threads",
  "--color",
  "--size",
  "--changed-within",
  "--changed-before",
  "--change-newer-than",
  "--change-older-than",
  "--newer",
  "--older",
  "--owner",
  "--ignore-file",
  "--max-results",
  "--path-separator",
  "--batch-size",
  "--format",
  "--and",
  "--max-buffer-time",
]);
/** `fd`'s short options that take a value (`-e log`, `-elog`). */
const FD_VALUED_SHORT = "deEtjcSo";
/** Its short options that take none. */
const FD_FLAGS = "HIusigFLlap0q1hV";

/** What a search reads: the folders it searches, the commands it runs, whether it deletes. */
export interface Search {
  roots: string[];
  runs: string[][];
  deletes: boolean;
  /** An option that isn't known, which may name another folder. */
  unknown?: string;
}

/** `find path… expression`: its paths, its `-exec` style commands and its `-delete`. */
export function readFind(args: string[]): Search {
  const runs: string[][] = [];
  let deletes = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "-delete") deletes = true;
    else if (FIND_RUNS.has(arg)) {
      const end = runEnd(args, i + 1);
      runs.push(args.slice(i + 1, end));
      i = end;
    }
  }
  return { roots: findPaths(args), runs, deletes };
}

/**
 * `fd [options] [pattern] [path…]`: the paths (and `--search-path`, `--base-directory`), and the
 * commands of `-x`/`--exec` and `-X`/`--exec-batch`, which take every word after them up to `;`.
 */
export function readFd(args: string[]): Search {
  const positional: string[] = [];
  const roots: string[] = [];
  const runs: string[][] = [];
  let unknown: string | undefined;
  const run = (first: string, from: number): number => {
    const end = runEnd(args, from);
    runs.push([...(first ? [first] : []), ...args.slice(from, end)]);
    return end;
  };
  let options = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (!options || !arg.startsWith("-") || arg === "-") {
      positional.push(arg);
    } else if (arg === "--") {
      options = false;
    } else if (arg.startsWith("--")) {
      const [name = "", ...value] = arg.split("=");
      const bound = value.length > 0 ? value.join("=") : undefined;
      if (FD_RUNS.has(name)) i = run(bound ?? "", i + 1);
      else if (FD_ROOTS.has(name)) roots.push(bound ?? (args[++i] as string));
      else if (FD_VALUED.has(name) && bound === undefined) i += 1;
    } else {
      // Short options, bundled or not (`-HIx rm`, `-elog`): `-x`/`-X` run the rest of the word
      // and the words after it; a valued one takes the rest of the word or the next word.
      for (let c = 1; c < arg.length; c += 1) {
        const ch = arg[c] as string;
        if (ch === "x" || ch === "X") {
          i = run(arg.slice(c + 1), i + 1);
          break;
        }
        // `-C dir` is `--base-directory`.
        if (ch === "C") {
          roots.push(arg.slice(c + 1) || (args[++i] ?? ""));
          break;
        }
        if (FD_VALUED_SHORT.includes(ch)) {
          if (c === arg.length - 1) i += 1;
          break;
        }
        if (!FD_FLAGS.includes(ch)) unknown = arg;
      }
    }
  }
  const found = [...roots, ...positional.slice(1)].filter(Boolean);
  return { roots: found, runs, deletes: false, unknown };
}

/**
 * Where a command run by `find -exec` or `fd -x` ends: at a `;` word, or (`find`'s batch form)
 * a `+` right after `{}`. The index of the terminator, or the end of the words.
 */
function runEnd(args: string[], from: number): number {
  for (let k = from; k < args.length; k += 1) {
    const word = args[k] as string;
    if (word === ";" || word === "\\;" || (word === "+" && args[k - 1] === "{}")) return k;
  }
  return args.length;
}

/** The command `xargs` runs: the words after its options. */
export function xargsCommand(args: string[]): string[] {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") return args.slice(i + 1);
    if (!arg.startsWith("-")) return args.slice(i);
    if (arg.startsWith("--")) {
      if (arg.length > 3 && XARGS_VALUED.some((long) => long.startsWith(arg))) i += 1;
      continue;
    }
    const at = [...arg].findIndex((c, k) => k > 0 && XARGS_SHORT.includes(c));
    if (at === arg.length - 1 && at > 0) i += 1;
  }
  return [];
}

/**
 * `find [-H|-L|-P] [-D x] [-O1] path… expression`: the paths. BSD's `find` has more options in
 * front, which may share a word (`-Ex`), and names a path with `-f`.
 */
export function findPaths(args: string[]): string[] {
  const named: string[] = [];
  let k = 0;
  for (; k < args.length; k += 1) {
    const arg = args[k] as string;
    if (arg === "-D") k += 1;
    else if (arg === "-f") named.push(args[++k] ?? "");
    else if (arg !== "--" && !/^-([EHLPXdsx]+|O\d*)$/.test(arg)) break;
  }
  const rest = args.slice(k);
  const end = rest.findIndex((a) => /^[-(!)]/.test(a));
  const paths = [...named.filter(Boolean), ...(end < 0 ? rest : rest.slice(0, end))];
  return args.includes("-files0-from") ? [...paths, UNREADABLE] : paths;
}
