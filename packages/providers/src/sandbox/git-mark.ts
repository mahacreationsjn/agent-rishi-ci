import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gitFolders } from "../util/git-head";

/**
 * The file in a repository's git folder that says a sandboxed agent has worked in it. It is
 * read-only inside the sandbox, like the repository's settings, and lists those of them that could
 * run a program or lead git elsewhere when the first sandbox started. Whoever runs git in the
 * repository outside a sandbox obeys no others (`apps/runner/src/git/untrusted.ts`): a read-only
 * file is protected only until a program outside replaces it, as `git config` does, and from then
 * on the agent could write it.
 */
const MARK = "agent-rishi-sandbox";

/** A setting that isn't in the mark is one the agent may have added. */
export type KnownSettings = ReadonlySet<string>;

export const settingEntry = (name: string, value: string): string => `${name}\n${value}`;

/** Settings that make git run a program, or decide where it reads and sends commits. */
const WATCHED =
  /^(core\.(fsmonitor|hookspath|sshcommand|askpass|gitproxy|alternaterefscommand|worktree)|credential\..*|filter\..*|diff\.(external|.*\.(command|textconv))|merge\..*\.driver|gpg\..*|hook\..*|http\..*|protocol\..*|remote\..*\.(url|pushurl|vcs|proxy|receivepack|uploadpack)|url\..*|gc\.recentobjectshook|include\..*|includeif\..*)$/i;

export const isWatchedSetting = (name: string): boolean => WATCHED.test(name);

export const markFile = (common: string): string => path.join(common, MARK);

function settingsOf(common: string): string[] {
  const out = execFileSync(
    "git",
    ["config", "--file", path.join(common, "config"), "--includes", "--null", "--list"],
    { cwd: common, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 },
  );
  // `name\nvalue`, or only `name` for one that is set without a value.
  return out
    .split("\0")
    .filter((entry) => isWatchedSetting(entry.split("\n", 1)[0] ?? ""))
    .map((entry) => (entry.includes("\n") ? entry : settingEntry(entry, "")));
}

/** Mark the repository whose git folder is `common`, unless it is marked. */
export function markSandboxed(common: string): void {
  if (statSync(markFile(common), { throwIfNoEntry: false })) return;
  let known: string[] = [];
  try {
    known = settingsOf(common);
  } catch {
    // Not readable: then none of them is known.
  }
  try {
    writeFileSync(markFile(common), JSON.stringify(known), { flag: "wx" });
  } catch {
    // Marked meanwhile, or not ours to write: then it isn't the sandbox's either.
  }
}

/**
 * Take the mark off the repository `cwd` is in, once its agents run without a sandbox: they can run
 * programs outside anyway, and the user's own hooks and filters count again.
 */
export function clearSandboxMark(cwd: string): void {
  const common = gitFolders(cwd)?.common;
  if (common) rmSync(markFile(common), { force: true });
}

/** A checkout whose repository a sandboxed agent worked in. */
export interface MarkedCheckout {
  /** The folder `.git` is in, and the git folder it stands for. */
  checkout: string;
  own: string;
  known: KnownSettings;
}

/** The checkout `cwd` is in, when its repository is marked. */
export function markedCheckout(cwd: string): MarkedCheckout | undefined {
  const at = gitFolders(cwd);
  const known = at && sandboxMark(at.common);
  return known && { checkout: at.checkout, own: at.own, known };
}

/** The settings the mark of `common` lists; undefined when no sandboxed agent worked there. */
export function sandboxMark(common: string): KnownSettings | undefined {
  let text: string;
  try {
    text = readFileSync(markFile(common), "utf8");
  } catch {
    return undefined;
  }
  try {
    const known = JSON.parse(text);
    return new Set(Array.isArray(known) ? known.filter((k) => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}
