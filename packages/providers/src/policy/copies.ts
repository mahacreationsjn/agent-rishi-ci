import { isScriptBlock, joinScriptBlocks, scriptBlockWords } from "./command-words";
import { readParams, SWITCHES, valuesOf } from "./item-writes";
import { isTempRoot, isWin, type PathContext } from "./paths";
import type { ShellDialect } from "./shell";

/**
 * Where a copy, move or file-writing command writes (§11.2): `cp`, `mv`, cmd's `copy`, `move`,
 * `xcopy` and `robocopy`, PowerShell's `Copy-Item` and `Move-Item`, the `cpy` and `cpx` packages,
 * and `tee`, `Set-Content`, `Out-File` and `Add-Content`.
 */

const COPIES = [
  ...["cp", "mv", "copy", "move", "copy-item", "move-item", "xcopy", "robocopy"],
  ...["cpi", "mi", "cpy", "cpx"],
];
/** The copies that take the file away from where it was. */
const MOVES = new Set(["mv", "move", "move-item", "mi"]);
const WRITERS = ["tee", "tee-object", "set-content", "out-file", "add-content", "sc", "ac"];
/** The names that are cmdlets in any shell; `cp`, `mv`, `copy`, `move` and `tee` only in PowerShell. */
const CMDLETS = /^(?:cpi|mi|sc|ac|[a-z]+-[a-z]+)$/;
/** The switches of the copying and writing cmdlets: their other parameters take a value. */
const CMDLET_SWITCHES = [
  ...SWITCHES,
  ...["recurse", "container", "append", "noclobber", "nonewline", "asbytestream"],
];
/** The options of `cp` and `mv` whose value may be the next word. */
const VALUED = /^(?:-[a-zA-Z]*[St]|--(?:suf\w*|ta\w*(?:-\w*)?))$/;
/** The context of a copy: the paths, and the shell the command runs in when it is known. */
type CopyContext = PathContext & { shell?: ShellDialect };

/** cmd's own copies, and the switches each takes. */
const CMD_SWITCHES = new Map<string, RegExp>([
  ["copy", /^\/(?:-?y|[abdvnzl])$/i],
  ["move", /^\/-?y$/i],
]);
/** A switch of `xcopy` or `robocopy`: `/E`, `/R:3`. */
const TOOL_SWITCH = /^\/[a-z]+(:\S*)?$/i;

/**
 * True when `word` is a switch of the copy `bin`, not a path. `copy` and `move` are cmd's own
 * commands only where cmd may be the shell; in PowerShell they are `Copy-Item` and `Move-Item`,
 * and `/o` is a path. `xcopy` and `robocopy` are programs that read `/X` as a switch in any shell
 * but a POSIX one on Windows, which hands them `/c` as the `C:` drive. For `cp` and `mv`, `/tmp`
 * is a path.
 */
function isSwitch(bin: string, word: string, ctx: CopyContext): boolean {
  if (bin === "xcopy" || bin === "robocopy") return ctx.shell !== "posix" && TOOL_SWITCH.test(word);
  const cmd = isWin(ctx) && ctx.shell !== "posix" && ctx.shell !== "powershell";
  return cmd && CMD_SWITCHES.get(bin)?.test(word) === true;
}

/** What a copy or write writes: the paths to judge, and the words naming them that read nothing. */
export interface CopyWrites {
  targets: string[];
  words: string[];
}

/**
 * The destination of a copy, move or write. One a script block computes (`-Destination
 * { 'C:\Old\' + $_.Name }`) may be named by any of its words.
 */
export function copyWrites(bin: string, args: string[], ctx: CopyContext): CopyWrites {
  const { dests, sources } = destinations(bin, args, ctx);
  const targets: string[] = MOVES.has(bin) && dests.length > 0 ? [...sources] : [];
  const words: string[] = [];
  for (const dest of dests) {
    if (isScriptBlock(dest)) {
      const named = scriptBlockWords(dest).filter((w) => !w.startsWith("-"));
      targets.push(...named);
      words.push(...named);
    } else {
      targets.push(...copyTargets(bin, sources, dest, ctx));
      words.push(dest);
    }
  }
  return { targets, words };
}

/**
 * The path-like words of a copy or write: not options or their values, nor cmd switches (`/E`,
 * `/R:3`). After `--` every word is one.
 */
function operands(bin: string, args: string[], ctx: CopyContext): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") return [...out, ...args.slice(i + 1)];
    if (arg.startsWith("-")) {
      if ((bin === "cp" || bin === "mv") && VALUED.test(arg)) i += 1;
    } else if (!isSwitch(bin, arg, ctx)) out.push(arg);
  }
  return out;
}

/** `cp -t DIR a b` and `mv --target-directory=DIR a b` name the destination first. */
function targetDirectory(bin: string, args: string[]): string | undefined {
  if (bin !== "cp" && bin !== "mv") return undefined;
  for (const [i, arg] of args.entries()) {
    if (arg === "--") return undefined;
    const long = /^--ta[a-z-]*(?:=(.*))?$/s.exec(arg);
    if (long) return long[1] ?? args[i + 1];
    const short = /^-[a-su-zA-Z]*t(.*)$/s.exec(arg);
    if (short) return short[1] || args[i + 1];
  }
  return undefined;
}

/** Where a copy, move or file-writing command writes (each a path, or a script block computing
 * one), and the words it copies. */
function destinations(
  bin: string,
  words: string[],
  ctx: CopyContext,
): { dests: string[]; sources: string[] } {
  const writes = WRITERS.includes(bin);
  if (!COPIES.includes(bin) && !writes) return { dests: [], sources: [] };
  const args = joinScriptBlocks(words);
  // `-Force`, `-ErrorAction Stop`: a cmdlet's parameters, whatever name it is called by.
  const parameters = args.some((a) => /^-[A-Z]?[a-z]{3,}(?::|$)/.test(a));
  if (CMDLETS.test(bin) || ctx.shell === "powershell" || (parameters && bin !== "robocopy")) {
    const { named, positional } = readParams(args, CMDLET_SWITCHES);
    const given = (names: string[]) => names.flatMap((name) => valuesOf(named, name));
    const paths = given(["path", "filepath", "literalpath", "lp", "pspath"]);
    if (bin === "robocopy" || bin === "xcopy") return external(bin, args, ctx);
    if (writes) {
      const files = paths.length > 0 ? paths : bin === "tee" ? positional : positional.slice(0, 1);
      return { dests: files.flatMap(listed), sources: [] };
    }
    const named2 = given(["destination"]);
    const dest =
      named2.length > 0 ? named2 : positional.slice(paths.length > 0 ? 0 : 1).slice(0, 1);
    const sources = paths.length > 0 ? paths : positional.slice(0, 1);
    // With one word only (`Copy-Item C:\x`) it is copied to where the shell is.
    return { dests: dest, sources: sources.flatMap(listed) };
  }
  if (writes) return { dests: operands(bin, args, ctx).flatMap(listed), sources: [] };
  return external(bin, args, ctx);
}

/** The destination of a copying program: named first (`-t dir`), second (robocopy) or last. */
function external(bin: string, args: string[], ctx: CopyContext) {
  const all = operands(bin, args, ctx);
  const directory = targetDirectory(bin, args);
  if (directory) return { dests: [directory], sources: all };
  const at = bin === "robocopy" ? 1 : all.length - 1;
  const dest = all[at];
  if (dest === undefined) return { dests: [], sources: all };
  return { dests: [dest], sources: all.filter((_, i) => i !== at) };
}

/** A word, and the elements of the PowerShell list it may be (`a,b`). */
const listed = (word: string): string[] =>
  word.includes(",") && !isScriptBlock(word) ? [word, ...word.split(",").filter(Boolean)] : [word];

/**
 * The paths a copy or write lands on. A copy into a temp directory itself (`cp a.png /tmp/`)
 * writes the copied names inside it, so they are checked instead (a secrets file there asks).
 */
function copyTargets(bin: string, sources: string[], dest: string, ctx: CopyContext): string[] {
  if (!COPIES.includes(bin) || !isTempRoot(dest, ctx)) return [dest];
  const names = sources
    .map(
      (s) =>
        s
          .replace(/[\\/]+$/, "")
          .split(/[\\/]/)
          .pop() ?? "",
    )
    .filter(Boolean);
  return names.length ? names.map((name) => `${dest.replace(/[\\/]+$/, "")}/${name}`) : [dest];
}
