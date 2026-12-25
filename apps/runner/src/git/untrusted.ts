import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  gitFolders,
  isWatchedSetting,
  type MarkedCheckout,
  markedCheckout,
  settingEntry,
} from "@agent-rishi/providers";
import { CommandError } from "../errors";

/**
 * Git runs programs that a repository's own settings name: hooks, filters, a file monitor. The
 * runner's git runs outside the agent sandbox, so in a repository a sandboxed agent worked in it
 * must not run any the agent could have added. The sandbox keeps those settings read-only, but
 * only until a program outside replaces the file (`git config` does), so they are checked before
 * each command that could obey one: only those the repository had before the first sandbox started
 * (its mark), and the user's own, count.
 */

/**
 * Commands that only read or set refs, objects and settings. Every other one may look at the
 * files, and run a filter on them: even `git write-tree` does.
 */
const HARMLESS = new Set([
  "init",
  "config",
  "rev-parse",
  "rev-list",
  "merge-base",
  "symbolic-ref",
  "show-ref",
  "for-each-ref",
  "cat-file",
  "remote",
]);
const REMOTE = new Set(["push", "fetch"]);

/** What stands for a setting that isn't obeyed, where git has a value for that. */
const NEUTRAL: [RegExp, string][] = [
  [/^core\.sshcommand$/, "ssh"],
  [/^core\.askpass$/, ""],
  [/^filter\..*\.(clean|smudge|process)$/, ""],
  [/^filter\..*\.required$/, "false"],
  [/^gpg\.(openpgp\.)?program$/, "gpg"],
  [/^gpg\.x509\.program$/, "gpgsm"],
  [/^gpg\.ssh\.program$/, "ssh-keygen"],
];

/** Settings only a command that talks to a remote obeys. */
const FOR_REMOTES =
  /^(core\.(gitproxy|alternaterefscommand|sshcommand|askpass)|credential\.|http\.|remote\.|url\.)/;

/** An address on a network; anything else is a folder or a program on this computer. */
const NETWORK = /^(https?|ssh|git):\/\/|^[\w.-]+@[\w.-]+:(?!:)/i;

/** The subcommand in `args`, after any `-c name=value`. */
export function subcommand(args: readonly string[]): string {
  let at = 0;
  while (args[at] === "-c") at += 2;
  return args[at] ?? "";
}

interface Setting {
  scope: string;
  name: string;
  value: string;
}

/** Parse `git config --show-scope --null --list`. */
function parseSettings(out: string): Setting[] {
  const fields = out.split("\0");
  const settings: Setting[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const entry = fields[i + 1] as string;
    const end = entry.indexOf("\n");
    settings.push({
      scope: fields[i] as string,
      name: end < 0 ? entry : entry.slice(0, end),
      value: end < 0 ? "" : entry.slice(end + 1),
    });
  }
  return settings;
}

const samePlace = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

/** Whether a watched setting changes nothing here, though the agent may have added it. */
function harmless({ name, value }: Setting, sub: string, at: MarkedCheckout): boolean {
  const key = name.toLowerCase();
  // Always overridden, or refused by an option of each command (`exec.ts`, `diff.ts`).
  if (/^(core\.(fsmonitor|hookspath)|diff\..*|merge\..*|protocol\..*|gc\..*)$/.test(key))
    return true;
  // What an included file sets is listed by its own name.
  if (/^include(if)?\./.test(key)) return true;
  if (key === "core.worktree") return samePlace(resolve(at.own, value), at.checkout);
  if (FOR_REMOTES.test(key) && !REMOTE.has(sub)) return true;
  if (/^remote\..*\.(url|pushurl)$/.test(key)) return NETWORK.test(value);
  const base = /^url\.(.*)\.(push)?insteadof$/i.exec(name)?.[1];
  if (base !== undefined) return NETWORK.test(base);
  return /^gpg\./.test(key) && !/(program|command)$/.test(key);
}

/** `settings` as the environment that gives them to git before any other. */
function asEnvironment(settings: [string, string][]): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(settings.length) };
  settings.forEach(([name, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = name;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/** The environment in which git obeys, of `all`, only what the user or the mark vouches for. */
function overrides(all: Setting[], sub: string, at: MarkedCheckout): Record<string, string> {
  const trusted = all.filter(
    (s) =>
      (s.scope !== "local" && s.scope !== "worktree") ||
      at.known.has(settingEntry(s.name, s.value)),
  );
  const added = all.filter(
    (s) => !trusted.includes(s) && isWatchedSetting(s.name) && !harmless(s, sub, at),
  );
  const set: [string, string][] = [
    ["protocol.ext.allow", "never"],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
    ["submodule.recurse", "false"],
    ["push.recurseSubmodules", "no"],
  ];
  let helpers = false;
  for (const { name } of added) {
    const key = name.toLowerCase();
    if (/^credential\.(.*\.)?helper$/.test(key)) {
      helpers = true;
      continue;
    }
    const hook = /^hook\.(.*)\.[^.]+$/i.exec(name)?.[1];
    const own = trusted.findLast((s) => s.name === name)?.value;
    const neutral = own ?? NEUTRAL.find(([pattern]) => pattern.test(key))?.[1];
    if (hook !== undefined) set.push([`hook.${hook}.enabled`, "false"]);
    else if (neutral !== undefined) set.push([name, neutral]);
    else {
      throw new CommandError(
        "git_setting_unknown",
        `The repository's git settings got ${name} after an agent started working there in a sandbox, so Agent Rishi doesn't use them. If you set it yourself, set it in your own git configuration (git config --global); if you didn't, remove it (git config --unset-all ${name}).`,
      );
    }
  }
  if (helpers) {
    // An empty one takes back those before it; then the user's own again, in their order.
    set.push(["credential.helper", ""]);
    for (const s of trusted) {
      if (/^credential\.(.*\.)?helper$/i.test(s.name)) set.push([s.name, s.value]);
    }
  }
  return asEnvironment(set);
}

/** What the runner's git must know about the repository it is about to run in. */
export interface Guard {
  /** A sandboxed agent worked here (or `untrusted` was asked for): run none of its hooks. */
  marked: boolean;
  env: Record<string, string>;
}

/**
 * How to run git's `args` in `cwd` (see above). `untrusted`: a repository inside an agent's
 * worktree, none of whose own settings count. `list` runs `git` with the given arguments there.
 */
export async function guard(
  cwd: string,
  args: readonly string[],
  untrusted: boolean,
  list: (args: string[]) => Promise<string>,
): Promise<Guard> {
  const folders = untrusted ? gitFolders(cwd) : undefined;
  const at: MarkedCheckout | undefined = folders
    ? { checkout: folders.checkout, own: folders.own, known: new Set() }
    : markedCheckout(cwd);
  if (!at) return { marked: untrusted, env: {} };
  const sub = subcommand(args);
  if (HARMLESS.has(sub)) return { marked: true, env: {} };
  const out = await list(["config", "--show-scope", "--includes", "--null", "--list"]);
  return { marked: true, env: overrides(parseSettings(out), sub, at) };
}
