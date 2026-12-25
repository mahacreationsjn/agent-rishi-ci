import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type PlainShell, parsePlainLine, readings } from "./plain-shell";
import { isCheck } from "./read-only-checks";
import { gitDenial, gitRefusesPatterns } from "./read-only-git";
import { optionSensitive, writingOptionDenial } from "./read-only-options";
import { ghDenial, sedDenial } from "./read-only-tools";
import type { ShellDialect } from "./shell-builder";

/**
 * Read-only sessions (the orchestrator and PMs, and agent sessions with the `read_only`
 * permission level, §11.2, and plan mode) may inspect a repository but never change it. This
 * allowlist decides which shell commands they may run, and lets through only what it fully
 * understands:
 *
 * - the line is plain (`./plain-shell`), read as the shell that runs it reads it;
 * - each program is on the list below or is one of the project's checks (`./read-only-checks`);
 * - a program with some option that writes or runs something gets only options that are known to
 *   read (`./read-only-options`, `./read-only-git`, `./read-only-tools`).
 *
 * Anything else is denied, whether it writes or just isn't known.
 */

/** Programs that only read (or print). */
const READ_ONLY_BINS = new Set([
  "ls",
  "dir",
  "cat",
  "type",
  "head",
  "tail",
  "less",
  "more",
  "wc",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "find",
  "fd",
  "tree",
  "pwd",
  "echo",
  "printf",
  "which",
  "where",
  "whoami",
  "date",
  "stat",
  "file",
  "du",
  "df",
  "sort",
  "uniq",
  "cut",
  "diff",
  "jq",
  "basename",
  "dirname",
  "realpath",
  "true",
  "get-childitem",
  "gci",
  "get-content",
  "gc",
  "get-item",
  "gi",
  "get-location",
  "gl",
  "select-string",
  "sls",
  "measure-object",
  "test-path",
  "resolve-path",
  "write-output",
  "write-host",
  "select-object",
  "where-object",
  "format-list",
  "format-table",
  "out-string",
  "sort-object",
  "gh",
  "nl",
  // Changing directory only moves where the next command runs, and `dirs` only shows (or clears)
  // the shell's own stack of them.
  "cd",
  "pushd",
  "popd",
  "dirs",
  "chdir",
  "set-location",
  "sl",
  "push-location",
  "pop-location",
]);

/** Where the system's own programs are; a path elsewhere may be the repository's file. */
const SYSTEM_PROGRAM: Record<PlainShell, RegExp> = {
  posix: /^\/(usr\/(local\/)?)?s?bin\/[^\\/]+$/,
  other: /^\/(usr\/(local\/)?)?s?bin\/[^\\/]+$/,
  powershell: /^[a-z]:[\\/]windows[\\/]system32[\\/][^\\/]+$/i,
  cmd: /^[a-z]:[\\/]windows[\\/]system32[\\/][^\\/]+$/i,
};

/** PowerShell's commands (`Get-ChildItem`), whose name counts in any case. */
const CMDLET = /^[a-z]+-[a-z]+$/i;
/**
 * A cmdlet's common parameters that store something in a variable, by any abbreviation: some
 * variables change what later commands do (`$PSDefaultParameterValues`).
 */
const STORES_VARIABLE = /^-(ov$|pv$|ev$|wv$|iv$|outv|pipelinev|errorv|warningv|informationv)/i;

/** Allowlisted names that are cmdlets in PowerShell. */
const ALIASES = new Set(
  "ls dir cat type echo pwd cd chdir pushd popd where gci gc gi gl sls sl".split(" "),
);

function variableDenial(name: string, args: string[]): string | undefined {
  const stores = args.find((a) => STORES_VARIABLE.test(a));
  return stores && `${name} ${stores} is not allowed in a read-only session`;
}

/**
 * The program a word names, or undefined for a file of the repository (`./cat`, `cat.bat`),
 * whatever its name. A POSIX shell tells `LS` from `ls`.
 */
function programName(word: string, shell: PlainShell): string | undefined {
  if (/\.(cmd|bat|ps1|sh)$/i.test(word)) return undefined;
  let name = word;
  if (/[\\/:]/.test(word)) {
    if (!SYSTEM_PROGRAM[shell].test(word)) return undefined;
    name = word.split(/[\\/]/).pop() as string;
  }
  name = name.replace(/\.exe$/i, "");
  const sameCase = (shell === "posix" || shell === "other") && !CMDLET.test(name);
  return sameCase ? name : name.toLowerCase();
}

/**
 * True when `name args` only reads or lists the files it names: a program on the read-only
 * allowlist, without the options that make it write or run something (`sort -o`, `find -exec`,
 * `rg --pre`). `git`, `gh` and `sed` have rules of their own and never count. `args` keep their
 * case. The risk classifier lets such a command read the session's own artifacts (#338).
 */
export function onlyReads(name: string, args: string[]): boolean {
  if (name === "git" || name === "gh" || name === "sed") return false;
  return READ_ONLY_BINS.has(name) && !writingOptionDenial(name, args);
}

/** Options of `readOnlyCommandDenial`. */
export interface ReadOnlyCommandOptions {
  /**
   * Also allow the project's checks (`pnpm test`, `tsc --noEmit`, `cargo check`, ...) without
   * fix, write or snapshot-update flags. On for agent sessions with the `read_only` level; off
   * for the orchestrator and PMs.
   */
  allowChecks?: boolean;
  /** The shell that runs the command. Not given or `auto`: any the platform's agents start. */
  shell?: ShellDialect;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** The folder the command runs in, where cmd looks for a program first (`git.bat`). */
  dir?: string;
}

/** Why a command is refused in a read-only session, or undefined when it may run. */
export function readOnlyCommandDenial(
  command: string,
  options: ReadOnlyCommandOptions = {},
): string | undefined {
  const shells = readings(options.shell ?? "auto", options.platform ?? process.platform);
  for (const shell of shells) {
    const reason = denialIn(shell, command, options);
    if (reason === undefined) continue;
    if (shell === shells[0]) return reason;
    const name = { posix: "bash", powershell: "PowerShell", cmd: "cmd", other: "your shell" }[
      shell
    ];
    return `${reason} (as ${name} reads it, and Agent Rishi can't tell which shell runs this; leave out special characters, and quote with " only)`;
  }
  return undefined;
}

/** cmd's own commands that move to another folder. They win over a file of that name. */
const MOVES = new Set(["cd", "chdir", "pushd"]);
const RUNNABLE = [".com", ".exe", ".bat", ".cmd"];

/** True when cmd, in `folder`, takes `name` for a program there rather than one on PATH. */
function runsFileOf(folder: string, name: string): boolean {
  return !MOVES.has(name) && RUNNABLE.some((ending) => existsSync(join(folder, name + ending)));
}

function denialIn(
  shell: PlainShell,
  command: string,
  { allowChecks, dir }: ReadOnlyCommandOptions,
): string | undefined {
  const line = parsePlainLine(command, shell);
  if (line.refused !== undefined) return line.refused;
  let folder = dir;
  for (const words of line.commands) {
    const [program, ...rest] = words;
    if (!program) continue;
    const name = program.glob ? undefined : programName(program.text, shell);
    if (name === undefined) {
      return `${program.text} is a file, not a program on the read-only allowlist`;
    }
    const args = rest.map((w) => w.text);
    if (shell === "cmd" && folder !== undefined) {
      if (runsFileOf(folder, name)) return `${name} is a file in ${folder}, which cmd runs instead`;
      if (MOVES.has(name)) folder = resolve(folder, args.findLast((a) => !/^\/d$/i.test(a)) ?? "");
    }
    const check = allowChecks && isCheck(name, args);
    // A pattern could expand to a file named like an option (`-o…`) that no check saw.
    if (
      (check || optionSensitive(name)) &&
      (rest.some((w) => w.glob && /^[-*?[^]/.test(w.text)) ||
        (rest.some((w) => w.glob) && refusesPatterns(name, args, rest)))
    ) {
      return `${name} with an unquoted pattern is not allowed in a read-only session; quote it`;
    }
    if (check) continue;
    const reason =
      programDenial(name, args) ??
      (shell === "powershell" && ALIASES.has(name) ? variableDenial(name, args) : undefined);
    if (reason) return reason;
  }
  return undefined;
}

/** Programs for which one more word, from a pattern that matches a file, means something else. */
function refusesPatterns(
  name: string,
  args: string[],
  words: readonly { text: string; glob: boolean }[],
): boolean {
  if (name === "git") return gitRefusesPatterns(args);
  // sed's script is its first word.
  if (name === "sed") return words.find((w) => !w.text.startsWith("-"))?.glob === true;
  return name === "uniq" || name === "date" || name === "gh" || name === "printf";
}

/**
 * Why program `name` run with `args` may change something, or undefined when it only reads: `git`,
 * `gh` and `sed` by their own rules, anything else by the allowlist and the options that make an
 * allowlisted program write or run something (`sort -o`). The project's checks don't count: they
 * run the project's code. `args` keep their case. The risk classifier asks for a command that
 * doesn't only read in a folder outside the worktree (`./run-folder`, #614).
 */
export function programDenial(name: string, args: string[]): string | undefined {
  if (name === "git") return gitDenial(args);
  if (name === "gh") return ghDenial(args);
  if (name === "sed") return sedDenial(args);
  if (!READ_ONLY_BINS.has(name)) {
    return `${name || "This command"} is not on the read-only allowlist`;
  }
  if (CMDLET.test(name)) {
    const stores = variableDenial(name, args);
    if (stores) return stores;
  }
  // Allowlisted programs still write or run things with some options (`sort -o`).
  return writingOptionDenial(name, args);
}
