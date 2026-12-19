import { type RiskAssessment, risky, SAFE } from "./assessment";

/** What the git rules know about the session. */
export interface GitContext {
  /** The branch the session owns (SessionOptions.ownBranch). */
  ownBranch?: string;
  /** The branch checked out in the worktree, read when needed. */
  currentBranch?: () => string | undefined;
  /** True when the command runs in the session's worktree (not `cd`'d or `-C`'d elsewhere). */
  inWorktree: boolean;
}

/**
 * Git rules of the risk classifier (§11.2): force pushes, deleting refs, global config. `args`
 * keep their case (`-D` is not `-d`, branch names are case-sensitive).
 */
export function classifyGit(
  args: string[],
  ctx: GitContext = { inWorktree: false },
): RiskAssessment {
  // Skip global options like `-C dir` / `-c k=v`; another directory is not the worktree.
  let i = 0;
  let elsewhere = false;
  const settings: string[] = [];
  while (i < args.length && args[i]?.startsWith("-")) {
    const option = args[i] as string;
    if (option === "-C" || option.startsWith("--git-dir") || option.startsWith("--work-tree")) {
      elsewhere = true;
    }
    if (option === "-c") settings.push(args[i + 1] ?? "");
    // `--config-env name=VAR` takes the value from the environment, so any value could be set.
    const env = option === "--config-env" ? args[i + 1] : option.match(/^--config-env=(.*)$/)?.[1];
    if (env) settings.push(`${env.split("=")[0]}=?`);
    i += GLOBAL_VALUED.has(option) ? 2 : 1;
  }
  const sub = args[i]?.toLowerCase();
  const raw = args.slice(i + 1).map(unabbreviated);
  const rest = raw.map((a) => a.toLowerCase());
  if (sub === "push") {
    if (settings.some((s) => forcesPush(...splitSetting(s)))) {
      return risky("git_destructive", "Force-pushes or mirrors, set in git's configuration");
    }
    return classifyPush(raw, { ...ctx, inWorktree: ctx.inWorktree && !elsewhere });
  }
  if (sub === "config" && writesConfig(rest) && setsForcedPush(raw)) {
    return risky("git_destructive", "Makes a remote's pushes force-push or mirror");
  }
  if (sub === "branch" && deletesUnmerged(raw)) {
    return risky("git_destructive", "Deletes a branch with unmerged work (-D)");
  }
  if (sub === "tag" && rest.some((a) => a === "-d" || a === "--delete")) {
    return risky("git_destructive", "Deletes a tag");
  }
  if (sub === "update-ref" && rest.includes("-d")) return risky("git_destructive", "Deletes a ref");
  if (sub === "config" && (rest.includes("--global") || rest.includes("--system"))) {
    if (writesConfig(rest)) return risky("outside_worktree", "Changes global git configuration");
  }
  return SAFE;
}

/** `name=value` of a `-c` setting; a bare name is set to true. */
function splitSetting(setting: string): [string, string] {
  const at = setting.indexOf("=");
  return at < 0 ? [setting, "true"] : [setting.slice(0, at), setting.slice(at + 1)];
}

/**
 * True when a setting makes `git push` force or mirror: `remote.<name>.push` with a `+` refspec,
 * or `remote.<name>.mirror` true. A value of `?` is unknown (`--config-env`) and counts.
 */
function forcesPush(name: string, value: string): boolean {
  const key = name.toLowerCase();
  if (!/^remote\..+\.(push|mirror)$/.test(key)) return false;
  if (value === "?") return true;
  if (key.endsWith(".push")) return value.trim().startsWith("+");
  return /^(true|yes|on|1)$/i.test(value.trim());
}

/** True when `git config <args>` sets a remote's push to force or its mirror on. */
function setsForcedPush(args: string[]): boolean {
  const at = args.findIndex((a) => /^remote\..+\.(push|mirror)$/i.test(a));
  if (at < 0) return false;
  return forcesPush(args[at] as string, args[at + 1] ?? "true");
}

/** git's own options that take the next word as their value. */
const GLOBAL_VALUED = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
]);

/** The long options the rules look for, in the order a shortened one is read as. */
const RULED = [
  "--delete",
  "--force",
  "--mirror",
  "--global",
  "--system",
  "--all",
  "--branches",
  "--tags",
  "--prune",
  "--force-with-lease",
];

/**
 * git takes any unique start of a long option (`--mirr` for `--mirror`). A start of one the rules
 * look for is read as that one: where git finds it ambiguous it refuses, so asking costs nothing.
 */
function unabbreviated(arg: string): string {
  if (!arg.startsWith("--") || arg.length < 4) return arg;
  const eq = arg.indexOf("=");
  const name = eq < 0 ? arg : arg.slice(0, eq);
  if (RULED.includes(name)) return arg;
  const full = RULED.find((option) => option.startsWith(name));
  return full ? full + (eq < 0 ? "" : arg.slice(eq)) : arg;
}

/**
 * `git branch` deleting without the merged check: `-D`, or `-d`/`--delete` with `--force`.
 * A plain `-d` refuses to delete unmerged work, so it is safe.
 */
function deletesUnmerged(args: string[]): boolean {
  const short = args.filter((a) => /^-[a-zA-Z]+$/.test(a));
  if (short.some((a) => a.includes("D"))) return true;
  const deletes = args.includes("--delete") || short.some((a) => a.includes("d"));
  const force = args.includes("--force") || short.some((a) => a.includes("f"));
  return deletes && force;
}

/** `git push` options that take the next word as their value. */
const PUSH_VALUED = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

/**
 * Force pushes and remote deletions ask. A force push with a lease (`--force-with-lease`) of
 * the session's own branch doesn't: it only rewrites the session's own work, and the lease
 * refuses if someone else pushed there since.
 */
function classifyPush(args: string[], ctx: GitContext): RiskAssessment {
  const flags = args.filter((a) => a.startsWith("-")).map((a) => a.toLowerCase());
  const operands = args.filter((a, i) => !a.startsWith("-") && !PUSH_VALUED.has(args[i - 1] ?? ""));
  if (operands.some((a) => a.startsWith("+") && a.length > 1)) {
    return risky("git_destructive", "Force-pushes a refspec");
  }
  if (
    flags.includes("--delete") ||
    flags.includes("-d") ||
    operands.some((a) => a.startsWith(":") && a.length > 1)
  ) {
    return risky("git_destructive", "Deletes a remote branch");
  }
  const hard = flags.some((a) => a === "--force" || a === "--mirror" || /^-[a-z]*f[a-z]*$/.test(a));
  const lease = flags.some((a) => a.startsWith("--force-with-lease"));
  if (hard || (lease && !pushesOwnBranch(flags, operands.slice(1), ctx))) {
    return risky("git_destructive", "Force-pushes, which can overwrite remote history");
  }
  return SAFE;
}

/** True when every ref the push updates is the session's own branch. */
function pushesOwnBranch(flags: string[], refspecs: string[], ctx: GitContext): boolean {
  const own = ctx.ownBranch;
  if (!own || !ctx.inWorktree) return false;
  if (flags.some((a) => ["--all", "--branches", "--tags", "--mirror", "--prune"].includes(a))) {
    return false;
  }
  const current = () => ctx.currentBranch?.();
  if (refspecs.length === 0) return current() === own;
  return refspecs.every((spec) => {
    const [src = "", dst] = spec.split(":");
    const target = (dst ?? (src === "HEAD" || src === "@" ? current() : src))?.replace(
      /^refs\/heads\//,
      "",
    );
    return target === own;
  });
}

/** `git config` options and subcommands that change the configuration. */
const CONFIG_WRITES = new Set([
  "--unset",
  "--unset-all",
  "--add",
  "--replace-all",
  "--edit",
  "-e",
  "--rename-section",
  "--remove-section",
  "set",
  "unset",
  "edit",
  "rename-section",
  "remove-section",
]);
/** `git config` options and subcommands that only read. */
const CONFIG_READS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--get-color",
  "--get-colorbool",
  "--list",
  "-l",
  "get",
  "list",
]);
/** `git config` options that take the next word as their value. */
const CONFIG_VALUED = new Set(["--type", "--default", "--file", "-f", "--blob", "--comment"]);

/**
 * True when `git config <rest>` changes something: a writing option or subcommand, or a name
 * and a value (`git config --global user.name x`). A bare name reads it.
 */
export function writesConfig(rest: string[]): boolean {
  const positional = rest.filter(
    (a, i) => !a.startsWith("-") && !CONFIG_VALUED.has(rest[i - 1] ?? ""),
  );
  // Subcommands (`git config get x`) come first; a later `list` is a value.
  const named = (set: Set<string>) =>
    rest.some((a) => a.startsWith("-") && set.has(a)) || set.has(positional[0] ?? "");
  if (named(CONFIG_WRITES)) return true;
  if (named(CONFIG_READS)) return false;
  return positional.length !== 1;
}
