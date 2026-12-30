import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PackageManager, ProjectDetection } from "@agent-rishi/contracts";
import { gitTrustArgs, hasGitFolder } from "@agent-rishi/providers";
import { badRequest, ServiceError } from "../errors";
import type { Exec } from "../exec";
import { readRepoFile } from "./repo-file";

/** No remote is longer; one that is counts as none. */
const MAX_REMOTE_URL = 2_048;

/** Remove credentials embedded in URLs (`https://user:token@host`). */
export function redactUrls(text: string): string {
  return text.replace(/\b([a-z][\w+.-]{0,20}:\/\/)[^@\s/]{1,1000}@/gi, "$1***@");
}

/** `owner/repo` from a GitHub remote URL (https, ssh or scp-style); null for other hosts. */
export function parseGitHubRemote(url: string): { owner: string; repo: string } | null {
  const trimmed = url.trim();
  const patterns = [
    /^https?:\/\/(?:[^@/]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
    /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i,
    /^ssh:\/\/git@github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  ];
  for (const pattern of patterns) {
    const m = pattern.exec(trimmed);
    if (m?.[1] && m[2]) return { owner: m[1], repo: m[2] };
  }
  return null;
}

/**
 * Validate a clone source. Accepts GitHub URLs, `owner/repo` shorthand (expanded to an https
 * GitHub URL) and other git URLs (https, ssh, file). Never anything that git could read as an
 * option.
 */
export function normalizeCloneUrl(input: string): { url: string; name: string } {
  const value = input.trim();
  if (!value || value.startsWith("-") || /\s/.test(value)) {
    throw badRequest("Enter a git URL or owner/repo", "invalid_clone_url");
  }
  if (/^[\w.-]+\/[\w.-]+$/.test(value)) {
    const [owner, repo] = value.split("/") as [string, string];
    const cleanRepo = repo.replace(/\.git$/, "");
    return { url: `https://github.com/${owner}/${cleanRepo}.git`, name: cleanRepo };
  }
  if (!/^(https?:\/\/|ssh:\/\/|git@[\w.-]+:|file:\/\/)/i.test(value)) {
    throw badRequest("Unsupported clone URL", "invalid_clone_url");
  }
  const last = value.replace(/\/+$/, "").split(/[/:]/).at(-1) ?? "";
  const name = last.replace(/\.git$/i, "");
  if (!name) throw badRequest("Cannot work out the repository name", "invalid_clone_url");
  return { url: value, name };
}

/** Package manager from lock files, then `package.json#packageManager`. */
export function detectPackageManager(dir: string): PackageManager | null {
  const locks: Array<[string, PackageManager]> = [
    ["pnpm-lock.yaml", "pnpm"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
  ];
  for (const [file, pm] of locks) if (existsSync(join(dir, file))) return pm;
  try {
    const pkg = JSON.parse(readRepoFile(dir, "package.json") ?? "") as {
      packageManager?: unknown;
    };
    if (typeof pkg.packageManager === "string") {
      const name = pkg.packageManager.split("@")[0];
      if (name === "pnpm" || name === "npm" || name === "yarn" || name === "bun") return name;
    }
    return "npm";
  } catch {
    return null;
  }
}

/** Worktree setup commands to suggest for a package manager (§14 step 5). */
export function suggestedSetup(pm: PackageManager | null): string[] {
  return pm ? [`${pm} install`] : [];
}

/** True when `path` exists and is a directory. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether two paths name the same folder, following symlinks (macOS `/var` → `/private/var`)
 * and ignoring case on Windows.
 */
export function sameRealPath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync.native(p);
    } catch {
      return resolve(p);
    }
  };
  const [x, y] = [real(a), real(b)];
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * How long git may take to say what a folder is. It takes well under a second, but a call into a
 * WSL folder from Windows can stall: 11 seconds have been seen.
 */
export const GIT_LOOK_TIMEOUT_MS = 60_000;

async function git(exec: Exec, cwd: string, args: string[]): Promise<string | null> {
  // WSL folders are trusted. Elsewhere git's ownership check stays: a `.git` that another user
  // put in a folder above must not become the project, whose setup commands run.
  const result = await exec("git", ["-C", cwd, ...gitTrustArgs(), ...args], {
    timeoutMs: GIT_LOOK_TIMEOUT_MS,
  });
  // No answer isn't "no repository" or "no remote": nothing may be recorded from it.
  if (result.timedOut) {
    throw new ServiceError(503, "git_timeout", `Git didn't answer in time for ${cwd}. Try again.`);
  }
  return result.code === 0 ? result.stdout.trim() || null : null;
}

/** A folder's git root (null: none) and package manager, before any remote or branch is read. */
function baseDetection(dir: string, root: string | null): ProjectDetection {
  const packageManager = detectPackageManager(dir);
  return {
    isGitRepo: root !== null,
    gitRoot: root ? resolve(root) : null,
    remoteUrl: null,
    github: null,
    defaultBranch: null,
    currentBranch: null,
    packageManager,
    suggestedSetupCommands: suggestedSetup(packageManager),
  };
}

/**
 * What `detectProject` finds in a folder that git can't find a checkout for, without running
 * git: there is no `.git` (a folder, or a worktree's file) in it or in any folder above it,
 * which is where git looks. Null when there is one: only git can tell what it is. Only a few
 * file checks, so server start runs it for every project before it serves anything (#454).
 */
export function detectPlainFolder(dir: string): ProjectDetection | null {
  for (let at = resolve(dir); ; ) {
    if (hasGitFolder(at)) return null;
    const parent = dirname(at);
    if (parent === at) return baseDetection(dir, null);
    at = parent;
  }
}

/**
 * Inspect a folder: git checkout, remote, GitHub coordinates, branches, package manager. Throws
 * `git_timeout` when git doesn't answer.
 */
export async function detectProject(exec: Exec, dir: string): Promise<ProjectDetection> {
  const root = await git(exec, dir, ["rev-parse", "--show-toplevel"]);
  const base = baseDetection(dir, root);
  if (!root) return base;

  const [rawRemote, originHead, current] = await Promise.all([
    git(exec, dir, ["remote", "get-url", "origin"]),
    git(exec, dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]),
    git(exec, dir, ["symbolic-ref", "--short", "HEAD"]),
  ]);
  // A token embedded in the remote URL must never reach the event log or the UI.
  const remoteUrl = rawRemote && rawRemote.length <= MAX_REMOTE_URL ? redactUrls(rawRemote) : null;
  const defaultBranch = originHead?.replace(/^origin\//, "") ?? current;
  const gh = remoteUrl ? parseGitHubRemote(remoteUrl) : null;
  return {
    ...base,
    remoteUrl,
    currentBranch: current,
    defaultBranch,
    github: gh && remoteUrl ? { ...gh, remoteUrl, defaultBranch: defaultBranch ?? "main" } : null,
  };
}
