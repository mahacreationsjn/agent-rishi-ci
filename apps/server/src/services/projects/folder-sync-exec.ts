import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { FolderSyncReason } from "@agent-rishi/contracts";
import { type Exec, type ExecResult, runTool } from "../exec";
import {
  buildWslExecCommand,
  type FolderTarget,
  isWslUncPrefix,
  normalizeFolderTarget,
  normalizeWslPath,
  parseWslUncPath,
  type RawExecResult,
  spawnWithInput,
  validateWslFolderPath,
} from "./folder-sync-wsl";

export {
  buildWslExecCommand,
  isWslUncPrefix,
  normalizeFolderTarget,
  normalizeWslPath,
  parseWslUncPath,
  validateWslFolderPath,
  validateWslName,
} from "./folder-sync-wsl";
export type { FolderTarget };

export interface FolderGitOptions {
  /** Read-only command: passes `--no-optional-locks` so `.git/index` isn't rewritten. */
  readOnly?: boolean;
  /** Working directory override (e.g. a temporary staging bare repository). */
  cwd?: string;
  /** Optional stdin input passed to the process. */
  input?: string | Buffer;
  /** Max stdout bytes kept (default 16 MiB). */
  maxOutput?: number;
  /** Command timeout in milliseconds. */
  timeoutMs?: number;
  /** Override platform for tests. */
  platform?: NodeJS.Platform;
  /** Override `wsl.exe` binary name for tests. */
  wslCommand?: string;
  /** Override `git` binary name for tests. */
  gitCommand?: string;
}

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const FETCH_GIT_TIMEOUT_MS = 120_000;
export const LARGE_GIT_OUTPUT = 64 * 1024 * 1024;

export const FOLDER_GIT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_PAGER: "cat",
  GIT_EDITOR: "true",
  LC_ALL: "C",
  GIT_LITERAL_PATHSPECS: "1",
};

/** Passed through `env` inside `wsl.exe --exec` so they reach Git inside WSL. */
export const FOLDER_GIT_ENV_ARGS = Object.entries(FOLDER_GIT_ENV).map(([k, v]) => `${k}=${v}`);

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
  const norm = normalizeFolderTarget(folder, platform);
  if (norm.kind === "wsl") {
    return `wsl:${(norm.wslDistro ?? "").toLowerCase()}:${normalizeWslPath(norm.path)}`;
  }
  const abs = resolve(norm.path);
  return platform === "win32" ? `local:${abs.toLowerCase()}` : `local:${abs}`;
}

/** True when `candidatePath` is the same folder as `folder` or a path inside it. */
export function isPathInsideFolder(
  folder: FolderTarget,
  candidatePath: string,
  platform = process.platform,
): boolean {
  const normFolder = normalizeFolderTarget(folder, platform);
  if (normFolder.kind === "wsl") {
    let candidateLinux = candidatePath;
    if (platform === "win32" && isWslUncPrefix(candidatePath)) {
      const parsed = parseWslUncPath(candidatePath);
      if (!parsed) return false;
      if (parsed.distro.toLowerCase() !== (normFolder.wslDistro ?? "").toLowerCase()) return false;
      candidateLinux = parsed.linuxPath;
    } else if (!candidatePath.startsWith("/") || candidatePath.includes("\\")) {
      return false;
    }
    const base = normalizeWslPath(normFolder.path);
    const target = normalizeWslPath(candidateLinux);
    return base === "/" ? true : target === base || target.startsWith(`${base}/`);
  }
  const norm = (p: string) => {
    const abs = resolve(p).replace(/[\\/]+$/, "");
    return platform === "win32" ? abs.toLowerCase() : abs;
  };
  const sep = platform === "win32" ? "\\" : "/";
  const base = norm(normFolder.path);
  const target = norm(candidatePath);
  return target === base || target.startsWith(`${base}${sep}`);
}

export interface BuiltGitCommand {
  command: string;
  args: string[];
}

/**
 * Build the argv to run `git` for either a local folder or a WSL folder (via `wsl.exe --exec env
 * ... git -C <dir> ...`). Never uses a shell and never adds `safe.directory` or `core.fileMode`.
 */
export function buildFolderGitCommand(
  rawFolder: FolderTarget,
  gitArgs: readonly string[],
  opts: FolderGitOptions = {},
): { ok: true; value: BuiltGitCommand } | { ok: false; reason: FolderSyncReason; message: string } {
  const platform = opts.platform ?? process.platform;
  const folder = normalizeFolderTarget(rawFolder, platform);
  const safeArgs = [
    ...FOLDER_GIT_SAFE_ARGS,
    ...(opts.readOnly ? ["--no-optional-locks"] : []),
    ...gitArgs,
  ];
  const targetDir = opts.cwd ?? folder.path;

  if (folder.kind === "wsl") {
    const pathErr = validateWslFolderPath(targetDir);
    if (pathErr) return { ok: false, reason: "missing_folder", message: pathErr };
    const built = buildWslExecCommand(
      folder,
      ["env", ...FOLDER_GIT_ENV_ARGS, "git", "-C", targetDir, ...safeArgs],
      { platform, wslCommand: opts.wslCommand },
    );
    if (!built.ok) return { ok: false, reason: "wsl_unavailable", message: built.message };
    return { ok: true, value: built.value };
  }

  if (platform === "win32" && isWslUncPrefix(targetDir)) {
    return {
      ok: false,
      reason: "wsl_unavailable",
      message: "Invalid WSL network path",
    };
  }
  return {
    ok: true,
    value: { command: opts.gitCommand ?? "git", args: ["-C", targetDir, ...safeArgs] },
  };
}

/** Run `git` against `folder` (local or inside WSL) with safety flags, env, and optional stdin. */
export async function runFolderGit(
  exec: Exec,
  rawFolder: FolderTarget,
  gitArgs: readonly string[],
  opts: FolderGitOptions = {},
): Promise<
  | { result: ExecResult & { stdoutBuf?: Buffer } }
  | { error: { reason: FolderSyncReason; message: string } }
> {
  const platform = opts.platform ?? process.platform;
  const folder = normalizeFolderTarget(rawFolder, platform);
  const built = buildFolderGitCommand(folder, gitArgs, opts);
  if (!built.ok) return { error: { reason: built.reason, message: built.message } };

  const result: ExecResult | RawExecResult =
    opts.input !== undefined || (opts.maxOutput !== undefined && exec === runTool)
      ? await spawnWithInput(built.value.command, built.value.args, {
          env: { ...process.env, ...FOLDER_GIT_ENV },
          input: opts.input,
          timeoutMs: opts.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
          maxOutput: opts.maxOutput,
        })
      : await exec(built.value.command, built.value.args, {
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
      error: { reason: "offline", message: `Git timed out running ${gitArgs[0] ?? "command"}` },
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

/** Check whether a fixed internal path (like `.git/index.lock`) exists (local or WSL `--exec`). */
export async function folderEntryExists(
  exec: Exec,
  rawFolder: FolderTarget,
  fullPath: string,
  kind: "any" | "dir" | "file" = "any",
  opts: FolderGitOptions = {},
): Promise<boolean> {
  const folder = normalizeFolderTarget(rawFolder, opts.platform ?? process.platform);
  if (folder.kind === "wsl") {
    const flag = kind === "dir" ? "-d" : kind === "file" ? "-f" : "-e";
    const cmd = buildWslExecCommand(folder, ["test", flag, fullPath], opts);
    if (!cmd.ok) return false;
    const res = await exec(cmd.value.command, cmd.value.args, { timeoutMs: 10_000 });
    if (res.code === 0) return true;
    if (kind === "any") {
      const sym = buildWslExecCommand(folder, ["test", "-L", fullPath], opts);
      if (!sym.ok) return false;
      return (await exec(sym.value.command, sym.value.args, { timeoutMs: 10_000 })).code === 0;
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
export function joinFolderPath(rawFolder: FolderTarget, base: string, rel: string): string {
  const folder = normalizeFolderTarget(rawFolder);
  if (folder.kind === "wsl") return `${base.replace(/\/+$/, "")}/${rel.replace(/^\/+/, "")}`;
  return join(base, ...rel.split("/"));
}

/** Create an isolated bare staging repository pointing alternates at `objectsDir` (no shell). */
export async function createStagingRepo(
  exec: Exec,
  rawFolder: FolderTarget,
  objectsDir: string,
  opts: FolderGitOptions = {},
): Promise<string | null> {
  const folder = normalizeFolderTarget(rawFolder, opts.platform ?? process.platform);
  if (folder.kind === "wsl") {
    const mk = buildWslExecCommand(folder, ["mktemp", "-d", "/tmp/agent-rishi-sync-XXXXXX"], opts);
    if (!mk.ok) return null;
    const res = await exec(mk.value.command, mk.value.args, { timeoutMs: 10_000 });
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
    const tee = buildWslExecCommand(folder, ["tee", `${dir}/objects/info/alternates`], opts);
    if (!tee.ok) {
      await removeStagingRepo(exec, folder, dir, opts);
      return null;
    }
    const written = await spawnWithInput(tee.value.command, tee.value.args, {
      input: `${objectsDir}\n`,
      timeoutMs: 10_000,
    });
    if (written.code !== 0) {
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
  rawFolder: FolderTarget,
  stagingDir: string,
  opts: FolderGitOptions = {},
): Promise<void> {
  const folder = normalizeFolderTarget(rawFolder, opts.platform ?? process.platform);
  if (folder.kind === "wsl") {
    const rm = buildWslExecCommand(folder, ["rm", "-rf", "--", stagingDir], opts);
    if (rm.ok)
      await exec(rm.value.command, rm.value.args, { timeoutMs: 10_000 }).catch(() => undefined);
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
  return trimmed.replace(/^(https?:\/\/)[^@/]+@/i, "$1").toLowerCase();
}
