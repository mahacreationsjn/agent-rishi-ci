import { spawn } from "node:child_process";
import type { ProjectCheckoutFolderKind } from "@agent-rishi/contracts";
import type { ExecResult } from "../exec";

/** A checkout folder target for git operations (primary or user-added). */
export interface FolderTarget {
  kind: ProjectCheckoutFolderKind;
  path: string;
  wslDistro: string | null;
  wslUser: string | null;
}

export const SAFE_WSL_NAME_RE = /^[a-zA-Z0-9._-]+$/;

/** Validate a WSL distribution or username token (strict allowlist). */
export function validateWslName(value: string, field: string): string | null {
  if (!value || value.length > 128 || !SAFE_WSL_NAME_RE.test(value)) {
    return `Invalid ${field}: "${value}"`;
  }
  return null;
}

/**
 * Validate a Linux-native absolute path inside WSL. Passed directly as an argv element with
 * `wsl.exe --exec` (never through a shell), so spaces are allowed while Windows paths,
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

/**
 * Parse a Windows WSL network path (`\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...`).
 * Returns null for non-WSL paths.
 */
export function parseWslUncPath(rawPath: string): { distro: string; linuxPath: string } | null {
  const match = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i.exec(
    rawPath.trim(),
  );
  if (!match?.[1]) return null;
  const distro = match[1];
  const rest = (match[2] ?? "").replaceAll("\\", "/");
  const linuxPath = normalizeWslPath(rest ? `/${rest}` : "/");
  if (validateWslName(distro, "WSL distribution") || validateWslFolderPath(linuxPath)) {
    return null;
  }
  return { distro, linuxPath };
}

/** True when `rawPath` starts with a WSL UNC prefix (`\\wsl.localhost\` or `\\wsl$\`). */
export function isWslUncPrefix(rawPath: string): boolean {
  return /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)(?:[\\/]|$)/i.test(rawPath.trim());
}

/**
 * Normalize a folder target: on Windows, a WSL UNC path (`\\wsl.localhost\...` or `\\wsl$\...`)
 * becomes a `kind: "wsl"` target so Git always runs inside that distribution.
 */
export function normalizeFolderTarget(
  folder: FolderTarget,
  platform = process.platform,
): FolderTarget {
  if (folder.kind === "wsl") {
    return { ...folder, path: normalizeWslPath(folder.path) };
  }
  if (platform === "win32") {
    const parsed = parseWslUncPath(folder.path);
    if (parsed) {
      return {
        kind: "wsl",
        path: parsed.linuxPath,
        wslDistro: parsed.distro,
        wslUser: folder.wslUser ?? null,
      };
    }
  }
  return folder;
}

/**
 * Single centralized builder for every `wsl.exe` invocation. Always uses `--exec` so WSL starts
 * the program directly without invoking a shell.
 */
export function buildWslExecCommand(
  folder: Pick<FolderTarget, "wslDistro" | "wslUser">,
  programAndArgs: readonly string[],
  opts: { platform?: NodeJS.Platform; wslCommand?: string } = {},
):
  | { ok: true; value: { command: string; args: string[] } }
  | { ok: false; message: string } {
  if ((opts.platform ?? process.platform) !== "win32") {
    return { ok: false, message: "WSL folders are only supported on Windows" };
  }
  const distroErr = validateWslName(folder.wslDistro ?? "", "WSL distribution");
  if (distroErr) return { ok: false, message: distroErr };
  if (folder.wslUser) {
    const userErr = validateWslName(folder.wslUser, "WSL username");
    if (userErr) return { ok: false, message: userErr };
  }
  const args = ["-d", folder.wslDistro as string];
  if (folder.wslUser) args.push("--user", folder.wslUser);
  args.push("--exec", ...programAndArgs);
  return { ok: true, value: { command: opts.wslCommand ?? "wsl.exe", args } };
}

export interface RawExecResult extends ExecResult {
  stdoutBuf: Buffer;
}

/** Spawn a command directly with optional stdin input and raw Buffer stdout (no shell). */
export function spawnWithInput(
  command: string,
  args: readonly string[],
  opts: {
    env?: NodeJS.ProcessEnv;
    input?: string | Buffer;
    timeoutMs?: number;
    maxOutput?: number;
  } = {},
): Promise<RawExecResult> {
  const max = opts.maxOutput ?? 16 * 1024 * 1024;
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;
    let settled = false;
    let notFound = false;

    const child = spawn(command, [...args], {
      env: opts.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdoutBuf = Buffer.concat(out);
      resolve({
        code,
        stdout: stdoutBuf.toString("utf8"),
        stdoutBuf,
        stderr: Buffer.concat(err).toString("utf8"),
        notFound,
        timedOut,
        path: notFound ? null : command,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      done(null);
    }, opts.timeoutMs ?? 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (outLen >= max) return;
      const take = chunk.length <= max - outLen ? chunk : chunk.subarray(0, max - outLen);
      out.push(take);
      outLen += take.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errLen >= 1024 * 1024) return;
      err.push(chunk);
      errLen += chunk.length;
    });
    child.stdin.on("error", () => undefined);
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") notFound = true;
      err.push(Buffer.from(error.message));
      done(null);
    });
    child.on("close", (code) => done(code));
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}
