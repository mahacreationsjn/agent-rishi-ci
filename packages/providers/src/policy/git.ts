import { gitTopLevel } from "../util/git-head";
import { type RiskAssessment, risky, SAFE } from "./assessment";
import { dropsGitSetting } from "./git-guard";
import { gitCommand } from "./git-options";
import { type PathContext, resolveAgainst, samePath } from "./paths";

/** What the git rules know about the session. */
export interface GitContext {
  /** The branch the session owns (SessionOptions.ownBranch). */
  ownBranch?: string;
  /** The branch checked out in the worktree, read when needed. */
  currentBranch?: () => string | undefined;
  /** True when the command runs in the session's worktree (not `cd`'d or `-C`'d elsewhere). */
  inWorktree: boolean;
  /** True when the repository there is the session's own, not one inside it (a submodule). */
  topLevel?: () => boolean;
  /** The remote branch `branch` is set to follow, when the repository's settings name one. */
  upstream?: (branch: string) => string | undefined;
}

/** True when the shell stands in the worktree's own repository, not in one nested in it. */
export function isTopLevel(ctx: PathContext): boolean {
  const here = resolveAgainst(".", ctx);
  if (samePath(here, ctx.cwd, ctx)) return true;
  if ((ctx.platform ?? process.platform) !== process.platform) return true;
  const top = gitTopLevel(here);
  // Without a repository on disk nothing can be nested in it.
  return top === undefined || samePath(top, ctx.cwd, ctx);
}

/**
 * Git rules of the risk classifier (§11.2): force pushes, deleting refs, global config. `args`
 * keep their case (`-D` is not `-d`, branch names are case-sensitive).
 */
export function classifyGit(
  args: string[],
  ctx: GitContext = { inWorktree: false },
): RiskAssessment {
  const { sub, rest: words, settings, elsewhere, unknown } = gitCommand(args);
  // `git -c alias.p='push --force' p`: judged as what the alias stands for.
  const alias = settings.find((s) => s.toLowerCase().startsWith(`alias.${sub}=`));
  const meaning = alias?.slice(alias.indexOf("=") + 1).trim();
  if (sub && meaning === "?") return risky("git_destructive", "Runs an alias it can't read");
  if (sub && meaning && !meaning.startsWith("!")) {
    const others = settings.filter((s) => s !== alias).flatMap((s) => ["-c", s]);
    const named = meaning.split(/\s+/);
    const where = elsewhere ? ["-C", "."] : [];
    return classifyGit([...where, ...others, ...named, ...words], ctx);
  }
  const raw = words.map(unabbreviated);
  const rest = raw.map((a) => a.toLowerCase());
  if (
    /^(update-ref|symbolic-ref|fetch|pull|push)$/.test(sub ?? "") &&
    rest.some(namesCheckpoints)
  ) {
    return risky("git_destructive", "Changes Agent Rishi's own checkpoints");
  }
  if (sub === "push" || sub === "send-pack" || sub === "http-push") {
    if (settings.some((s) => forcesPush(...splitSetting(s)))) {
      return risky("git_destructive", "Force-pushes or mirrors, set in git's configuration");
    }
    // A setting may send the branch to another one (`push.default=upstream`).
    const redirected = settings.some((s) => /^(push\.|branch\.|remote\.|url\.)/i.test(s));
    const own = ctx.inWorktree && !elsewhere && !redirected && ctx.topLevel?.() !== false;
    return classifyPush(raw, { ...ctx, inWorktree: own && sub === "push" });
  }
  if (sub === "remote" && rest[0] === "add" && rest.some((a) => /^--mirror(=push)?$/.test(a))) {
    return risky("git_destructive", "Makes a remote's pushes mirror this repository");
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
  if (sub === "update-ref" && rest.some((a) => a === "-d" || a.startsWith("--std"))) {
    return risky("git_destructive", "Deletes a ref");
  }
  if (sub === "config" && (rest.includes("--global") || rest.includes("--system"))) {
    if (writesConfig(rest)) return risky("outside_worktree", "Changes global git configuration");
  }
  if (sub === "config" && ctx.inWorktree && !elsewhere && ctx.topLevel?.() !== false) {
    if (changesSharedSettings(raw)) {
      return risky(
        "outside_worktree",
        "Changes the settings of the whole repository, which the project's own folder and its other worktrees use too (for one command: git -c name=value)",
      );
    }
  }
  if (settings.some(dropsGitSetting)) {
    return risky("outside_worktree", "Has git obey bare repositories it comes across");
  }
  if (unknown !== undefined) {
    return risky("git_destructive", `Gives git ${unknown}, an option that isn't known`);
  }
  return SAFE;
}

/** The refs a session's code is compared with and restored from, which worktrees share. */
const namesCheckpoints = (arg: string) => arg.includes("refs/agent-rishi/");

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

/**
 * True when `git config <args>` writes a setting of the repository that says how git treats its
 * files, or what git trusts (`core.filemode`, `core.hooksPath`): all its worktrees share them, the
 * project's own folder first. A name or an alias is the agent's to set, and so are this worktree's
 * settings (`--worktree`) and another file's.
 */
function changesSharedSettings(args: string[]): boolean {
  const rest = args.map((a) => a.toLowerCase());
  if (!writesConfig(rest)) return false;
  if (rest.some((a) => /^(?:-f|--file|--worktree|--global|--system|--blob)(?:=|$)/.test(a))) {
    return false;
  }
  const key = rest.find((a, i) => /^[\w-]+\..+/.test(a) && !CONFIG_VALUED.has(rest[i - 1] ?? ""));
  return /^(?:core|safe|extensions)\./.test(key ?? "");
}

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
    flags.includes("--prune") ||
    flags.some((a) => /^-[a-z46]*d/.test(a)) ||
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
  if (refspecs.length === 0) return current() === own && (ctx.upstream?.(own) ?? own) === own;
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

/** Every long option of `git config`, which it takes by any beginning that fits one only. */
const CONFIG_LONG = [
  ...CONFIG_WRITES,
  ...CONFIG_READS,
  ...["--global", "--system", "--local", "--worktree", "--file", "--blob", "--type", "--bool"],
  ...["--int", "--path", "--null", "--name-only", "--show-origin", "--show-scope", "--includes"],
  ...["--default", "--value", "--fixed-value", "--comment", "--append", "--all", "--url"],
].filter((name) => name.startsWith("--"));

/** A shortened option of `git config` in full; one that fits several is read as a write if any is. */
function configOption(arg: string): string {
  if (!/^--[a-z]/.test(arg) || CONFIG_LONG.includes(arg)) return arg;
  const fits = CONFIG_LONG.filter((name) => name.startsWith(arg));
  return fits.find((name) => CONFIG_WRITES.has(name)) ?? fits[0] ?? arg;
}

/**
 * True when `git config <rest>` changes something: a writing option or subcommand, or a name
 * and a value (`git config --global user.name x`). A bare name reads it.
 */
export function writesConfig(given: string[]): boolean {
  const rest = given.map(configOption);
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

/**
 * The files outside git's own store that `git <args>` shows or takes in: `diff --no-index`,
 * `grep --no-index`, `hash-object`, `config --file`.
 */
export function gitReads(args: readonly string[]): string[] {
  const { sub, rest } = gitCommand(args);
  const operands = rest.filter((a) => !a.startsWith("-"));
  if (sub === "hash-object") return operands;
  if ((sub === "diff" || sub === "grep") && rest.some((a) => a.startsWith("--no-i"))) {
    return operands;
  }
  if (sub !== "config") return [];
  return rest.flatMap((a, i) => {
    if (a === "-f" || a === "--file") return rest[i + 1] ?? [];
    return /^--file=(.+)$/s.exec(a)?.[1] ?? [];
  });
}

/** `gh api` deleting a remote ref, or moving one by force, like `git push --force`. */
export function githubRefChange(args: readonly string[]): RiskAssessment {
  if (args[0] !== "api" || !args.some((a) => /(^|\/)git\/refs(\/|$)/.test(a))) return SAFE;
  const line = args.join(" ");
  const method = /(?:^|\s)(?:-[a-zA-Z]*X\s*|--method[= ])(\w+)/.exec(line)?.[1]?.toUpperCase();
  if (method === "DELETE") return risky("git_destructive", "Deletes a remote ref");
  if (/\bforce=(?!false\b)/.test(line) || /--input\b/.test(line)) {
    return risky("git_destructive", "Force-updates a remote ref");
  }
  return SAFE;
}
