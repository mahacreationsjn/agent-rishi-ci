import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { FolderSyncReason, ProjectCheckoutFolderKind } from "@agent-rishi/contracts";
import type { Exec, ExecResult } from "../exec";

/** A checkout folder target for git operations (primary or user-added). */
export interface FolderTarget {
  kind: ProjectCheckoutFolderKind;
  path: string;
  wslDistro: string | null;
  wslUser: string | null;
}

export interface FolderGitOptions {
  /** Read-only command: passes `--no-optional-locks` so `.git/index` isn't rewritten. */
  readOnly?: boolean;
  /** Working directory override (e.g. a temporary staging bare repository). */
  cwd?: string;
  /** Optional stdin input (used only if needed). */
  timeoutMs?: number;
  /** Override platform for tests. */
  platform?: NodeJS.Platform;
  /** Override `wsl.exe` binary name for tests. */
  wslCommand?: string;
  /** Override `git` binary name for tests. */
  gitCommand?: string;
}

export const SAFE_WSL_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const FETCH_GIT_TIMEOUT_MS = 120_000;

export const FOLDER_GIT_ENV: NodeJS.ProcessEnv = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_PAGER: "cat",
  GIT_EDITOR: "true",
  LC_ALL: "C",
};

/** Global `-c` overrides that prevent hooks, fsmonitor, auto GC and maintenance. */
export const FOLDER_GIT_SAFE_ARGS = [
  "-c",
  "core.quotepath=off",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
] as const;

/** Validate a WSL distribution or username token (strict allowlist, no shell chars). */
export function validateWslName(value: string, field: string): string | null {
  if (!value || value.length > 128 || !SAFE_WSL_NAME_RE.test(value)) {
    return `Invalid ${field}: "${value}"`;
  }
  return null;
}

/**
 * Validate a Linux-native absolute path inside WSL. Passed directly as an argv element to
 * `wsl.exe -- git -C <path>` (never through a shell), so spaces are allowed while Windows paths,
 * backslashes, control chars, NUL bytes, newlines, and `..` segments are rejected.
 */
export function validateWslFolderPath(path: string): string | null {
  if (!path || path.length > 1024) return "Enter a Linux path inside WSL (e.g. /home/user/repo)";
  if (/^[a-zA-Z]:[\\/]/.test(path) || path.includes("\\")) {
    return "WSL folders require a Linux-native path (e.g. /home/user/repo)";
  }
  if (!path.startsWith("/")) return "WSL folder path must be absolute (start with /)";
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return "WSL folder path contains invalid control characters";
  }
  if (path.split("/").includes("..")) return "Path traversal '..' is not allowed";
  return null;
}

/** Normalize a WSL Linux path (collapse repeated slashes, drop trailing slash except `/`). */
export function normalizeWslPath(path: string): string {
  const collapsed = path.replace(/\/+/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

/** Validate a local checkout folder path. */
export function validateLocalFolderPath(path: string): string | null {
  if (!path || path.length > 1024) return "Enter an absolute folder path";
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return "Folder path contains invalid control characters";
  }
  if (!isAbsolute(path)) return "Folder path must be absolute";
  return null;
}

/** Canonical mutex key so two references to the same folder never sync concurrently. */
export function canonicalFolderKey(folder: FolderTarget, platform = process.platform): string {
  if (folder.kind === "wsl") {
    return `wsl:${folder.wslDistro ?? ""}:${normalizeWslPath(folder.path)}`;
  }
  const abs = resolve(folder.path);
  return platform === "win32" ? `local:${abs.toLowerCase()}` : `local:${abs}`;
}

/** True when `candidate` is the same folder as `folder` or a path inside it. */
export function isPathInsideFolder(
  folder: FolderTarget,
  candidatePath: string,
  platform = process.platform,
): boolean {
  if (folder.kind === "wsl") {
    // Only match Linux-native absolute paths against WSL folders.
    if (!candidatePath.startsWith("/") || candidatePath.includes("\\")) return false;
    const base = normalizeWslPath(folder.path);
    const target = normalizeWslPath(candidatePath);
    return base === "/" ? true : target === base || target.startsWith(`${base}/`);
  }
  const norm = (p: string) => {
    const abs = resolve(p).replace(/[\\/]+$/, "");
    return platform === "win32" ? abs.toLowerCase() : abs;
  };
  const sep = platform === "win32" ? "\\" : "/";
  const base = norm(folder.path);
  const target = norm(candidatePath);
  return target === base || target.startsWith(`${base}${sep}`);
}

export interface BuiltGitCommand {
  command: string;
  args: string[];
  cwd?: string;
}

/** Build the argv to run `git` for either a local folder or a WSL folder (inside WSL). */
export function buildFolderGitCommand(
  folder: FolderTarget,
  gitArgs: readonly string[],
  opts: FolderGitOptions = {},
): { ok: true; value: BuiltGitCommand } | { ok: false; reason: FolderSyncReason; message: string } {
  const safeArgs = [
    ...FOLDER_GIT_SAFE_ARGS,
    ...(opts.readOnly ? ["--no-optional-locks"] : []),
    ...gitArgs,
  ];
  const targetDir = opts.cwd ?? folder.path;

  if (folder.kind === "wsl") {
    const platform = opts.platform ?? process.platform;
    if (platform !== "win32") {
      return {
        ok: false,
        reason: "wsl_unavailable",
        message: "WSL folders are only supported on Windows",
      };
    }
    const distroErr = validateWslName(folder.wslDistro ?? "", "WSL distribution");
    if (distroErr) return { ok: false, reason: "wsl_unavailable", message: distroErr };
    if (folder.wslUser) {
      const userErr = validateWslName(folder.wslUser, "WSL username");
      if (userErr) return { ok: false, reason: "wsl_unavailable", message: userErr };
    }
    const pathErr = validateWslFolderPath(targetDir);
    if (pathErr) return { ok: false, reason: "missing_folder", message: pathErr };
    const wslArgs = ["-d", folder.wslDistro as string];
    if (folder.wslUser) wslArgs.push("--user", folder.wslUser);
    wslArgs.push("--", "git", "-C", targetDir, ...safeArgs);
    return {
      ok: true,
      value: { command: opts.wslCommand ?? "wsl.exe", args: wslArgs },
    };
  }

  return {
    ok: true,
    value: {
      command: opts.gitCommand ?? "git",
      args: ["-C", targetDir, ...safeArgs],
    },
  };
}

/** Build the argv for a small non-git utility command inside WSL (`test`, `mktemp`, `rm`). */
function buildWslUtility(
  folder: FolderTarget,
  utilityArgs: readonly string[],
  opts: FolderGitOptions = {},
): BuiltGitCommand | null {
  if ((opts.platform ?? process.platform) !== "win32") return null;
  if (!folder.wslDistro || validateWslName(folder.wslDistro, "WSL distribution")) return null;
  if (folder.wslUser && validateWslName(folder.wslUser, "WSL username")) return null;
  const args = ["-d", folder.wslDistro];
  if (folder.wslUser) args.push("--user", folder.wslUser);
  args.push("--", ...utilityArgs);
  return { command: opts.wslCommand ?? "wsl.exe", args };
}

/** Run `git` against `folder` (local or inside WSL) with all safety flags and non-interactive env. */
export async function runFolderGit(
  exec: Exec,
  folder: FolderTarget,
  gitArgs: readonly string[],
  opts: FolderGitOptions = {},
): Promise<{ result: ExecResult } | { error: { reason: FolderSyncReason; message: string } }> {
  const built = buildFolderGitCommand(folder, gitArgs, opts);
  if (!built.ok) return { error: { reason: built.reason, message: built.message } };
  const result = await exec(built.value.command, built.value.args, {
    timeoutMs: opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    env: FOLDER_GIT_ENV,
  });
  if (result.notFound) {
    return {
      error: {
        reason: folder.kind === "wsl" ? "wsl_unavailable" : "git_error",
        message: folder.kind === "wsl" ? "wsl.exe not found" : "git is not installed",
      },
    };
  }
  if (result.timedOut) {
    return {
      error: {
        reason: "offline",
        message: `Git timed out running ${gitArgs[0] ?? "command"}`,
      },
    };
  }
  return { result };
}

export async function runFolderFetchTimeout(
  exec: Exec,
  folder: FolderTarget,
  gitArgs: readonly string[],
  opts: FolderGitOptions = {},
) {
  return runFolderGit(exec, folder, gitArgs, { ...opts, timeoutMs: FETCH_GIT_TIMEOUT_MS });
}

/** Check whether a path exists inside the folder's environment (local or WSL). */
export async function folderEntryExists(
  exec: Exec,
  folder: FolderTarget,
  fullPath: string,
  kind: "any" | "dir" | "file" = "any",
  opts: FolderGitOptions = {},
): Promise<boolean> {
  if (folder.kind === "wsl") {
    const flag = kind === "dir" ? "-d" : kind === "file" ? "-f" : "-e";
    const cmd = buildWslUtility(folder, ["test", flag, fullPath], opts);
    if (!cmd) return false;
    const res = await exec(cmd.command, cmd.args, { timeoutMs: 10_000 });
    if (res.code === 0) return true;
    // Check dangling symlinks when testing `"any"` (`test -L`).
    if (kind === "any") {
      const sym = buildWslUtility(folder, ["test", "-L", fullPath], opts);
      if (!sym) return false;
      return (await exec(sym.command, sym.args, { timeoutMs: 10_000 })).code === 0;
    }
    return false;
  }
  try {
    const stat = lstatSync(fullPath);
    if (kind === "dir") return stat.isDirectory();
    if (kind === "file") return stat.isFile() || stat.isSymbolicLink();
    return true;
  } catch {
    return false;
  }
}

/** Join a base folder path and a relative posix path in the folder's native format. */
export function joinFolderPath(folder: FolderTarget, base: string, rel: string): string {
  if (folder.kind === "wsl") {
    return `${base.replace(/\/+$/, "")}/${rel.replace(/^\/+/, "")}`;
  }
  return join(base, ...rel.split("/"));
}

/** Create an isolated bare staging repository pointing alternates at `objectsDir`. */
export async function createStagingRepo(
  exec: Exec,
  folder: FolderTarget,
  objectsDir: string,
  opts: FolderGitOptions = {},
): Promise<string | null> {
  if (folder.kind === "wsl") {
    const mk = buildWslUtility(folder, ["mktemp", "-d", "/tmp/agent-rishi-sync-XXXXXX"], opts);
    if (!mk) return null;
    const res = await exec(mk.command, mk.args, { timeoutMs: 10_000 });
    if (res.code !== 0) return null;
    const dir = res.stdout.trim();
    if (validateWslFolderPath(dir)) return null;
    const init = await runFolderGit(exec, folder, ["init", "--bare", "--quiet"], {
      ...opts,
      cwd: dir,
    });
    if ("error" in init || init.result.code !== 0) {
      await removeStagingRepo(exec, folder, dir, opts);
      return null;
    }
    const write = buildWslUtility(
      folder,
      ["sh", "-c", 'printf "%s\\n" "$1" > "$2"', "_", objectsDir, `${dir}/objects/info/alternates`],
      opts,
    );
    if (!write || (await exec(write.command, write.args, { timeoutMs: 10_000 })).code !== 0) {
      await removeStagingRepo(exec, folder, dir, opts);
      return null;
    }
    return dir;
  }
  const dir = mkdtempSync(join(tmpdir(), "agent-rishi-sync-"));
  const init = await runFolderGit(exec, folder, ["init", "--bare", "--quiet"], {
    ...opts,
    cwd: dir,
  });
  if ("error" in init || init.result.code !== 0) {
    await removeStagingRepo(exec, folder, dir, opts);
    return null;
  }
  writeFileSync(join(dir, "objects", "info", "alternates"), `${objectsDir}\n`, "utf8");
  return dir;
}

export async function removeStagingRepo(
  exec: Exec,
  folder: FolderTarget,
  stagingDir: string,
  opts: FolderGitOptions = {},
): Promise<void> {
  if (folder.kind === "wsl") {
    const rm = buildWslUtility(folder, ["rm", "-rf", "--", stagingDir], opts);
    if (rm) await exec(rm.command, rm.args, { timeoutMs: 10_000 }).catch(() => undefined);
    return;
  }
  try {
    rmSync(stagingDir, { recursive: true, force: true });
  } catch {
    // best-effort temp cleanup
  }
}

/** Classify stderr from a failed git command into a concise `FolderSyncReason`. */
export function classifyGitError(stderr: string): { reason: FolderSyncReason; message: string } {
  const lower = stderr.toLowerCase();
  const firstLine = stderr.trim().split(/\r?\n/)[0]?.slice(0, 200) || "Git command failed";
  if (lower.includes("dubious ownership") || lower.includes("detected dubious ownership")) {
    return { reason: "ownership_mismatch", message: "Folder ownership does not match Git user" };
  }
  if (
    lower.includes("authentication failed") ||
    lower.includes("could not read username") ||
    lower.includes("permission denied") ||
    lower.includes("returned error: 401") ||
    lower.includes("returned error: 403")
  ) {
    return { reason: "auth_failed", message: "Authentication failed" };
  }
  if (
    lower.includes("could not resolve host") ||
    lower.includes("failed to connect") ||
    lower.includes("network is unreachable") ||
    lower.includes("connection refused") ||
    lower.includes("connection timed out") ||
    lower.includes("timed out") ||
    lower.includes("unable to access") ||
    lower.includes("could not read from remote repository")
  ) {
    return { reason: "offline", message: "Remote is unreachable (offline)" };
  }
  return { reason: "git_error", message: firstLine };
}

/** Normalize a remote URL for repository identity comparison (strips `.git` and trailing `/`). */
export function normalizeRemoteIdentity(url: string): string {
  const trimmed = url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  // Strip embedded credentials from http(s) URLs.
  return trimmed.replace(/^(https?:\/\/)[^@/]+@/i, "$1").toLowerCase();
}
