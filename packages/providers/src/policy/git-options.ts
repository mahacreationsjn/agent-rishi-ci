/**
 * git's own options, before its subcommand, read once for every rule (§11.2): a rule that took an
 * option's value for the subcommand would judge the wrong command.
 */

/** Options that take the next word as their value, unless it is bound with `=`. */
const VALUED = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--attr-source",
  "--shallow-file",
]);
const FLAGS = new Set([
  "-p",
  "--paginate",
  "-P",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-advice",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--exec-path",
  "--html-path",
  "--man-path",
  "--info-path",
  "--list-cmds",
  "--version",
  "-v",
  "--help",
  "-h",
]);

export interface GitCommand {
  /** The subcommand, lower-cased, and the words after it. */
  sub: string;
  rest: string[];
  /** The folders `-C` moves into, in order. */
  folders: string[];
  /** `-c name=value` settings; `name=?` for one whose value comes from the environment. */
  settings: string[];
  /** Another repository or worktree is named (`-C`, `--git-dir`, `--work-tree`). */
  elsewhere: boolean;
  /** An option that isn't known: what follows it may be its value. */
  unknown?: string;
}

/** Read the words after `git`. */
export function gitCommand(args: readonly string[]): GitCommand {
  const out: GitCommand = { sub: "", rest: [], folders: [], settings: [], elsewhere: false };
  let i = 0;
  for (; i < args.length && args[i]?.startsWith("-"); i += 1) {
    const arg = args[i] as string;
    // `-cname=value`, written together.
    const attached = /^-([cC])(.+)$/s.exec(arg);
    const bound = /^(--[a-z-]+)=(.*)$/s.exec(arg);
    const name = attached ? `-${attached[1]}` : (bound?.[1] ?? arg);
    if (!VALUED.has(name)) {
      if (!FLAGS.has(name)) out.unknown ??= arg;
      continue;
    }
    const value = attached?.[2] ?? bound?.[2] ?? args[++i] ?? "";
    if (name === "-c") out.settings.push(value);
    else if (name === "--config-env") out.settings.push(`${value.split("=")[0]}=?`);
    else if (name === "-C") out.folders.push(value);
    if (name === "-C" || name === "--git-dir" || name === "--work-tree") out.elsewhere = true;
  }
  out.sub = args[i]?.toLowerCase() ?? "";
  out.rest = args.slice(i + 1);
  return out;
}
