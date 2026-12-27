import { isWin, type PathContext } from "./paths";
import { resolveAliases } from "./ps-aliases";
import { parseShell, type ShellDialect, type SimpleCommand } from "./shell";
import type { Scope } from "./shell-builder";
import type { EscapeMode } from "./shell-escapes";
import { groupInputs } from "./stdin-scripts";
import { unclearLine } from "./unclear";
import { resolveVariables } from "./variables";
import { countRead, type Work } from "./work";

/**
 * The ways a command line may be read (§11.2), by how its shell reads escapes (`./shell-escapes`).
 * The risk classifier judges each reading and keeps the most severe verdict, so an escape can't
 * make a command look as if it stays in the worktree when the shell that runs it would leave it.
 *
 * - PowerShell: backslashes are separators (its backtick escape is read by the lexer).
 * - A POSIX shell: escapes are taken out. On Windows (Git Bash) the command is also read as
 *   written, so a Windows path keeps its separators.
 * - cmd: only `"` quotes and `^` escapes (`cmdLine`), and also as a shell that isn't known.
 * - A shell that isn't known: as written, as PowerShell and cmd read it, and the POSIX way. On
 *   Windows the POSIX reading is the careful one, which leaves ordinary Windows paths alone, and
 *   cmd's `^` escapes are read too. Then by the rules of each shell it may be.
 *
 * In each reading, the variables the command line sets are filled in where it uses them
 * (`./variables`). `scope`: the ones set before it, for a script that runs in the same shell.
 * A reading of a line that isn't clear in its shell ends with a command that says why
 * (`./unclear`).
 */
export function shellReadings(
  src: string,
  dialect: ShellDialect,
  ctx: PathContext & { work?: Work },
  scope?: Scope,
): SimpleCommand[][] {
  const win = isWin(ctx);
  const lexer = dialect === "cmd" ? "auto" : dialect;
  const read = (text: string, as: ShellDialect, mode: EscapeMode) => {
    countRead(ctx, text.length);
    const list = resolveAliases(groupInputs(parseShell(text, as, mode)));
    return resolveVariables(list, new Map(scope));
  };
  const out = escapeModes(src, lexer, win).map((mode) => read(src, lexer, mode));
  if (dialect === "auto") {
    const bash = read(src, "posix", win ? "careful" : "posix");
    out.push(win ? withoutCmdlets(bash) : bash);
    if (win) out.push(read(src, "powershell", "keep"));
  }
  if (dialect === "cmd") out.push(read(cmdLine(src), "posix", "posix"));
  else if (dialect === "auto" && win) {
    out.push(withoutCmdlets(read(cmdLine(src), "posix", "posix")));
  }
  const shells = shellsOf(dialect, win);
  const found = shells.flatMap((shell) => unclearLine(src, shell) ?? []);
  // Of several shells, one that refuses the line runs nothing; the others are read all the same.
  const unclear =
    found.find((u) => !u.refused) ?? (found.length === shells.length ? found[0] : undefined);
  if (unclear) {
    const refused = unclear.refused ? { refused: true as const } : {};
    out[0]?.push({ words: [], writes: [], nested: [], unclear: unclear.reason, ...refused });
  }
  return out;
}

/** PowerShell's commands, which no other shell has: their verb, then a noun. */
const CMDLET =
  /^(?:add|clear|compare|compress|convert(?:from|to)?|copy|disable|enable|exit|expand|export|foreach|format|get|group|import|install|invoke|join|measure|move|new|out|pop|push|read|receive|register|remove|rename|resolve|restart|resume|select|send|set|sort|split|start|stop|suspend|tee|test|trace|uninstall|unregister|update|wait|where|write)-[a-z]+$/i;

/** `list` as Bash or cmd run it when the line may be PowerShell's: its cmdlets run nothing there. */
const withoutCmdlets = (list: SimpleCommand[]): SimpleCommand[] =>
  list.filter((cmd) => !CMDLET.test(cmd.words[0] ?? ""));

/** The shells `unclearLine` knows that may read the line. */
function shellsOf(dialect: ShellDialect, win: boolean): ("posix" | "powershell")[] {
  if (dialect === "cmd") return [];
  if (dialect !== "auto") return [dialect];
  return win ? ["posix", "powershell"] : ["posix"];
}

function escapeModes(src: string, dialect: ShellDialect, win: boolean): EscapeMode[] {
  if (dialect === "powershell") return ["keep"];
  // `$'…'` is read with the backslashes.
  const escapes = src.includes("\\") || src.includes("$'");
  if (dialect === "posix") return win && escapes ? ["posix", "keep"] : ["posix"];
  const modes: EscapeMode[] = ["keep"];
  if (escapes) modes.push(win ? "careful" : "posix");
  if (win && src.includes("^")) modes.push("caret");
  return modes;
}

/** cmd's own commands, whose name ends at a switch written right after it (`rd/s/q x`). */
const CMD_BUILTIN =
  /^(rd|rmdir|del|erase|md|mkdir|cd|chdir|copy|move|ren|rename|type|dir|echo|set|start|call|mklink|assoc|ftype|pushd|for|if)(?=[/.\\,;=])/i;

/**
 * A cmd line written for a POSIX shell that would run the same: cmd knows no `'`, `#`, backtick
 * or `;`, escapes with `^`, and skips `,`, `;` and `=` before a command. `(…)` groups, `&`, `|` and
 * redirects are the same, and `%NAME%` stays as it is. A redirect's file ends at `,`, `;` or `=` as at
 * a space (`2>/dev/null;`).
 */
export function cmdLine(src: string): string {
  let out = "";
  let start = true;
  /** Inside a redirect: `before` its file's name (cmd skips the same marks there), then `in` it. */
  let file: "before" | "in" | undefined;
  for (let i = 0; i < src.length; ) {
    const c = src[i] as string;
    if (file && c !== "\n" && /[\s,;=]/.test(c)) {
      if (file === "in") file = undefined;
      out += /\s/.test(c) ? c : " ";
      i += 1;
      continue;
    }
    if (c === ">" || c === "<") file = "before";
    else if (file) file = /[&|()\n]/.test(c) ? undefined : "in";
    if (start && /[\s,;=@(]/.test(c)) {
      out += /[\s(]/.test(c) ? c : " ";
      i += 1;
      continue;
    }
    if (start) {
      start = false;
      const builtin = CMD_BUILTIN.exec(src.slice(i, i + 12));
      if (builtin) {
        out += `${builtin[0]} `;
        i += builtin[0].length;
        continue;
      }
    }
    if (c === '"') {
      const close = src.indexOf('"', i + 1);
      const end = close < 0 ? src.length : close;
      out += `'${src.slice(i + 1, end).replaceAll("'", "'\\''")}'`;
      i = end + 1;
    } else if (c === "^") {
      const next = src[i + 1];
      if (next !== undefined && next !== "\n" && next !== "\r")
        out += `'${next === "'" ? "'\\''" : next}'`;
      i += 2;
    } else if (/['#`;$\\*?[\]{}~!]/.test(c)) {
      out += `\\${c}`;
      i += 1;
    } else {
      if (c === "&" || c === "|" || c === "\n") start = true;
      out += c;
      i += 1;
    }
  }
  return out;
}
