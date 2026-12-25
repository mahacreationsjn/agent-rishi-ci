import { quoteForShell } from "../util/shell-command";

/**
 * What tmux and screen run or type in a terminal they already have (§11.2): `tmux run-shell '…'`,
 * `tmux send-keys '…' Enter`, `screen -X stuff '…'`. The classifier judges it like a command
 * given to a shell, since it runs outside what it can see otherwise. `./wrappers` reads the forms
 * that open a new terminal (`tmux new '…'`, `screen -dm …`).
 */

/** tmux subcommands by their full name and alias. tmux also takes the start of a full name. */
const TMUX_ALIASES: Record<string, string> = {
  run: "run-shell",
  send: "send-keys",
  respawnp: "respawn-pane",
  respawnw: "respawn-window",
  popup: "display-popup",
  pipep: "pipe-pane",
  if: "if-shell",
  bind: "bind-key",
  confirm: "confirm-before",
  setb: "set-buffer",
  set: "set-option",
  setw: "set-window-option",
  menu: "display-menu",
  new: "new-session",
  neww: "new-window",
  splitw: "split-window",
  saveb: "save-buffer",
  loadb: "load-buffer",
  source: "source-file",
};
/** tmux options whose value it runs, or types into a shell. */
const TMUX_RUNS = ["default-command", "default-shell", "copy-command", "lock-command", "editor"];

/** Short options of those subcommands that take a value. */
const TMUX_VALUED: Record<string, string> = {
  "run-shell": "cdt",
  "send-keys": "cNt",
  "respawn-pane": "cet",
  "respawn-window": "cet",
  "display-popup": "bcdehsStTwxy",
  "pipe-pane": "t",
  "if-shell": "t",
  "bind-key": "NT",
  "set-hook": "tB",
  "confirm-before": "cpt",
  "command-prompt": "IptT",
  "set-buffer": "bnt",
  "set-option": "t",
  "set-window-option": "t",
  "display-menu": "bcCHsStTxy",
  "choose-tree": "fFKOt",
  "choose-client": "fFKOt",
  "choose-buffer": "fFKOt",
  "display-panes": "dt",
  "new-session": "ceFfnstxy",
  "new-window": "ceFnt",
  "split-window": "ceFlpt",
  "save-buffer": "b",
  "load-buffer": "bt",
  "source-file": "t",
};

/** A key name that ends the line typed so far. */
const ENTER = /^(enter|kpenter|c-m|c-j|\^m|\^j)$/i;

const quoted = (words: readonly string[]) => words.map((w) => quoteForShell(w, "posix")).join(" ");
const inShell = (lines: readonly string[]): string[] => ["sh", "-c", lines.join("\n")];

/** `args` split into short options with their values and the words after them. */
function options(args: readonly string[], valued: string): { flags: string; rest: string[] } {
  let flags = "";
  let i = 0;
  for (; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") return { flags, rest: args.slice(i + 1) };
    if (!/^-[a-zA-Z0-9]/.test(arg)) break;
    for (const [at, letter] of [...arg.slice(1)].entries()) {
      flags += letter;
      if (!valued.includes(letter)) continue;
      if (at === arg.length - 2) i += 1;
      break;
    }
  }
  return { flags, rest: args.slice(i) };
}

/** The lines `tmux send-keys` types: each word as it is, `Space` and `Enter` as what they type. */
function typed(keys: readonly string[]): string {
  let text = "";
  for (const key of keys) {
    if (ENTER.test(key)) text += "\n";
    else if (/^space$/i.test(key)) text += " ";
    // Words are typed with nothing between them; a space keeps `rm -rf` and `/x` readable.
    else text += `${text === "" || /\s$/.test(text) ? "" : " "}${key}`;
  }
  return text;
}

/** The shell lines one tmux command runs, or undefined for one that runs none. */
function tmuxLines(words: readonly string[]): string[] | undefined {
  const word = words[0]?.toLowerCase() ?? "";
  const name =
    TMUX_ALIASES[word] ?? Object.keys(TMUX_VALUED).find((n) => word !== "" && n.startsWith(word));
  if (!name) return undefined;
  const { flags, rest } = options(words.slice(1), TMUX_VALUED[name] ?? "");
  /** A tmux command written as one string, or as words. */
  const tmux = (command: readonly string[]) =>
    command.length === 1 ? `tmux ${command[0]}` : `tmux ${quoted(command)}`;
  switch (name) {
    case "run-shell":
      return flags.includes("C") ? [tmux(rest)] : [rest.join(" ")];
    case "respawn-pane":
    case "respawn-window":
    case "display-popup":
    case "pipe-pane":
      return [rest.join(" ")];
    case "set-buffer":
      return [rest.join(" ")];
    case "save-buffer":
      return [`cat > ${quoted(rest.slice(0, 1))}`];
    case "send-keys":
      // In copy mode it names an action, some of which pipe to a command.
      return flags.includes("X") ? [rest.slice(1).join(" ")] : [typed(rest)];
    case "if-shell":
      return [rest[0] ?? "", ...rest.slice(1).map((command) => `tmux ${command}`)];
    case "bind-key":
    case "set-hook":
      return rest.length > 1 ? [tmux(rest.slice(1))] : undefined;
    case "confirm-before":
    case "command-prompt":
      return rest.length > 0 ? [tmux(rest)] : undefined;
    case "display-menu":
    case "choose-tree":
    case "choose-client":
    case "choose-buffer":
    case "display-panes":
      return rest.map((command) => `tmux ${command}`);
    case "set-option":
    case "set-window-option":
      return TMUX_RUNS.some((name) => (rest[0] ?? "") !== "" && name.startsWith(rest[0] ?? ""))
        ? [rest.slice(1).join(" ")]
        : undefined;
    default:
      return undefined;
  }
}

/** Commands in a tmux format, which tmux runs to fill it in: `#(command)`, parentheses counted. */
function formatCommands(args: readonly string[]): string[] {
  return args.flatMap((arg) => {
    const out: string[] = [];
    for (let at = arg.indexOf("#("); at >= 0; at = arg.indexOf("#(", at + 2)) {
      let depth = 1;
      let i = at + 2;
      for (; i < arg.length && depth > 0; i += 1) {
        if (arg[i] === "(") depth += 1;
        else if (arg[i] === ")") depth -= 1;
      }
      out.push(arg.slice(at + 2, depth === 0 ? i - 1 : i));
    }
    return out;
  });
}

/**
 * What `tmux <args>` runs in a terminal or shell of its own making, as a command; undefined when
 * it runs nothing or only opens a new terminal (`./wrappers` reads that).
 */
export function tmuxCommand(args: readonly string[]): string[] | undefined {
  // `tmux a \; b`: several tmux commands, also split by a word's last `;`.
  const parts: string[][] = [[]];
  for (const arg of args) {
    const ends = arg.endsWith(";");
    const word = ends ? arg.replace(/\\?;$/, "") : arg;
    if (word !== "" || !ends) parts.at(-1)?.push(word);
    if (ends) parts.push([]);
  }
  const commands = parts.filter((part) => part.length > 0);
  if (commands.length > 1) return inShell(commands.map((part) => `tmux ${quoted(part)}`));

  const own = commands[0] ?? [];
  // Its own `-c`, among the options before the subcommand, is a command line for a shell.
  const after = options(own, "cfLST").rest;
  const front = own.slice(0, own.length - after.length);
  const command = front.findIndex((arg) => /^-[a-zA-Z]*c$/.test(arg));
  if (command >= 0) return inShell([front[command + 1] ?? ""]);
  const words = after;
  // What opens a terminal is read whole by `./wrappers`.
  const formats = /^(new|split)/i.test(words[0] ?? "") ? [] : formatCommands(own);
  const lines = tmuxLines(words);
  if (!lines && formats.length === 0) return undefined;
  const runs = [...(lines ?? []), ...formats].filter((line) => line.trim() !== "");
  return runs.length > 0 ? inShell(runs) : undefined;
}

/** screen's ways to write the Enter key in `stuff`: `^M`, `\n`, `\r`, `\015`. */
const SCREEN_ENTER = /\^[MJ]|\\(?:n|r|015|012)|\r/gi;

/** The shell line a screen command (`screen -X …`) runs or types, if any. */
function screenLine(words: readonly string[]): string | undefined {
  const [name = "", ...rest] = words;
  switch (name.toLowerCase()) {
    case "stuff":
      return rest.join(" ").replace(SCREEN_ENTER, "\n");
    case "register":
      return rest.slice(1).join(" ").replace(SCREEN_ENTER, "\n");
    case "exec":
      // `exec [[fdpat] command]`: the pattern says which streams it takes (`.!`, `!..|`).
      return quoted(/^[.!:|]+$/.test(rest[0] ?? "") ? rest.slice(1) : rest);
    case "screen":
      return `screen ${quoted(rest)}`;
    case "eval":
      return rest.map((command) => `screen -X ${command}`).join("\n");
    case "at":
    case "bind":
    case "bindkey":
    case "idle":
      return rest.length > 1 ? `screen -X ${quoted(rest.slice(1))}` : undefined;
    case "backtick":
      return quoted(rest.slice(3));
    // Files it writes: the paste buffer, the window, a log.
    case "writebuf":
    case "hardcopy":
    case "logfile":
      return `cat > ${quoted(rest.filter((w) => !w.startsWith("-")).slice(-1))}`;
    case "shell":
    case "defshell":
      return rest.join(" ");
    default:
      return undefined;
  }
}

/**
 * What `screen … -X <command>` runs or types in a session that is open, as a command. Empty when
 * that command runs nothing (`screen -X quit`); undefined without `-X`.
 */
export function screenCommand(args: readonly string[]): string[] | undefined {
  const at = args.findIndex((arg) => /^-[a-zA-Z]*X$/.test(arg));
  if (at < 0) return undefined;
  const line = screenLine(args.slice(at + 1));
  return line?.trim() ? inShell([line]) : [];
}
