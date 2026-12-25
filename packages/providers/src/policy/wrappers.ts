import { screenCommand, tmuxCommand } from "./multiplexers";
import { ELEVATORS, WRAPPERS, type WrapperSpec } from "./wrapper-table";

/**
 * Programs that run another command (§11.2): elevation (`sudo -u root rm …`) and wrappers
 * (`timeout 9 rm …`, `nice -n 5 rm …`, `busybox rm …`, `wsl rm …`, `gosu user rm …`), also through a
 * subcommand of their own (`conda run`, `mise exec … --`, `tmux new '…'`). `./command-words`'
 * `unwrap` skips their own options, with the values those take, so the classifier judges the
 * command they run. They are recognised by basename (`/usr/bin/sudo`, `timeout.exe`).
 */

/** `sh -c` given `line`, as the wrappers that hand a shell one command line run it. */
const inShell = (line: string): string[] => ["sh", "-c", line];

/** True for a program that runs a command with other privileges (`sudo`, `doas`, `runas`). */
export const elevates = (bin: string): boolean => ELEVATORS.has(bin);

/**
 * The command `bin` runs, given the words after it: those after its options and operands (or its
 * subcommand, or `--`). Empty when it runs none (`sudo -v`, `mise exec node@20`); undefined when
 * `bin` is no wrapper, is given another subcommand (`conda install x`), or only describes a
 * command (`command -v git`). Folders it moves into are added to `chdir`.
 */
export function wrappedCommand(bin: string, args: string[], chdir: string[]): string[] | undefined {
  const spec = ELEVATORS.get(bin) ?? WRAPPERS.get(bin);
  if (!spec) return undefined;
  // What they run or type in a terminal that is open already.
  const sent =
    bin === "tmux" ? tmuxCommand(args) : bin === "screen" ? screenCommand(args) : undefined;
  if (sent) return sent;
  if (bin === "runas") return runasCommand(args);
  if (spec.command) {
    const { short, long } = spec.command;
    // Also after other short options: `script -qc '…'`, `su -lc '…'`. Only among its own words:
    // `flock x find y -exec rm …` gives `-exec` to `find`.
    const own = args.slice(0, ownWords(spec, args));
    const named = (a: string) =>
      (short !== undefined && /^-[a-zA-Z]*$/.test(a) && a.endsWith(short)) ||
      (a.length > 3 && long.startsWith(a));
    const at = own.findIndex((a) => named(a) || a.startsWith(`${long}=`));
    const arg = own[at] ?? "";
    const given = named(arg) ? args[at + 1] : arg.slice(long.length + 1);
    if (at >= 0 && given !== undefined) return inShell(given);
  }
  // `taskset -c 0,1 command`: the list of CPUs is the option's value, and no mask follows.
  let operands = spec.operands ?? (bin === "taskset" ? 1 : 0);
  // The subcommand that runs a command, once it is found (or when none is needed).
  let sub = spec.sub === undefined;
  let dashed = false;
  // Folders it moves into, kept once it is known to run a command.
  const moves: string[] = [];
  let i = 0;
  for (; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") {
      dashed = true;
      i += 1;
      break;
    }
    if (spec.slash && arg.startsWith("/")) continue;
    if (!arg.startsWith("-") || arg === "-") {
      if (!sub) {
        const word = arg.toLowerCase();
        const fits = (name: string) => name === word || (spec.prefixes && name.startsWith(word));
        if (!spec.sub?.some(fits)) return undefined;
        sub = true;
        continue;
      }
      // `mise exec node@20 -- cmd`: the words before `--` name tools, not the command.
      if (spec.dashes) continue;
      break;
    }
    if (arg.startsWith("--")) {
      const [name = "", ...value] = arg.split("=");
      const takes = longOption(spec, name) !== undefined;
      const given = value.length > 0 ? value.join("=") : takes ? args[++i] : undefined;
      if (spec.chdir?.long && longOption(spec, name) === spec.chdir.long && given !== undefined) {
        moves.push(given);
      }
      if (bin === "taskset" && takes) operands = 0;
      continue;
    }
    // `nice -10`: a number, not a cluster of options.
    if (/^-\d+$/.test(arg)) continue;
    const letters = [...arg.slice(1)];
    if (spec.describes && letters.some((c) => spec.describes?.includes(c))) return undefined;
    const at = letters.findIndex((c) => spec.short?.includes(c));
    if (at < 0) continue;
    const given = arg.slice(at + 2) || args[++i];
    if (letters[at] === spec.chdir?.short && given !== undefined) moves.push(given);
    if (bin === "taskset") operands = 0;
  }
  if (!sub) return undefined;
  chdir.push(...moves);
  if (spec.dashes && !dashed) return [];
  const rest = args.slice(i + operands);
  return spec.shell && rest.length > 0 ? inShell(rest.join(" ")) : rest;
}

/** The long option with a value that `name` is, exactly or by a beginning (`--kill`). */
const longOption = (spec: WrapperSpec, name: string): string | undefined =>
  spec.long?.includes(name)
    ? name
    : name.length > 3
      ? spec.long?.find((long) => long.startsWith(name))
      : undefined;

/**
 * How many of `args` are the wrapper's own: its options with their values, its operands (a lock
 * file, a user), and the options right after those (`flock x -c '…'`, `su user -c '…'`).
 */
function ownWords(spec: WrapperSpec, args: string[]): number {
  let operands = Math.max(spec.operands ?? 0, 1);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") return i;
    if (!arg.startsWith("-") || arg === "-") {
      if (arg !== "-" && operands-- === 0) return i;
      if (spec.sub?.includes(arg.toLowerCase())) operands += 1;
      continue;
    }
    const command = spec.command;
    const short = /^-[a-zA-Z]+$/.test(arg) ? arg : "";
    if (command?.short && short.endsWith(command.short)) {
      i += 1;
      continue;
    }
    const at = [...short].findIndex((c, k) => k > 0 && spec.short?.includes(c));
    if (at === arg.length - 1 && at > 0) i += 1;
    else if (arg.startsWith("--") && !arg.includes("=") && longOption(spec, arg)) i += 1;
  }
  return args.length;
}

/** `runas /user:x "cmd /c …"`: the command is one string, a command line of its own. */
function runasCommand(args: string[]): string[] {
  const words = args.filter((a) => !a.startsWith("/"));
  return words.length === 0 ? [] : ["cmd", "/c", words.join(" ")];
}

/** The files the wrappers in front of a command write themselves: `time -o x`, `script x`. */
export function wrapperWrites(words: readonly string[]): string[] {
  const out: string[] = [];
  for (const [at, word] of words.entries()) {
    const bin = word.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
    const spec = WRAPPERS.get(bin);
    const args = words.slice(at + 1);
    if (bin === "script") {
      const own = args.slice(0, ownWords(spec as WrapperSpec, args));
      const command = own.findIndex((a) => /^-[a-zA-Z]*c$/.test(a) || a === "--command");
      const file = own.find((a, i) => !a.startsWith("-") && (command < 0 || i !== command + 1));
      if (file !== undefined) out.push(file);
      return out;
    }
    if (!spec?.writes) {
      if (!spec && !ELEVATORS.has(bin) && !/^-|=/.test(word) && at > 0) return out;
      continue;
    }
    const { short = "", long = "" } = spec.writes;
    for (const [i, arg] of args.entries()) {
      if (!arg.startsWith("-")) break;
      const next = args[i + 1];
      if (new RegExp(`^-[a-zA-Z]*${short}$`).test(arg) && next !== undefined) out.push(next);
      else if (arg.startsWith(`${long}=`)) out.push(arg.slice(long.length + 1));
      else if (arg === long && next !== undefined) out.push(next);
      else if (!arg.startsWith("--") && spec.short && spec.short.includes(arg.at(-1) ?? "")) break;
    }
    // Options after one with a value: `time -f x -o file`.
    const later = args.indexOf(`-${short}`);
    const value = args[later + 1];
    if (later > 0 && value !== undefined && !out.includes(value)) out.push(value);
  }
  return out;
}
