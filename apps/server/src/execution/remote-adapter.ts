import {
  AGENT_RISHI_VERSION,
  type ExecutionTarget,
  type Project,
  type RuntimeSandboxCapability,
} from "@agent-rishi/contracts";
import type { ExecLinkConfig } from "../runner/transport-exec";
import { BackendError } from "./backend";

export interface RemoteDetectResult {
  available: boolean;
  code:
    | "ok"
    | "unsupported_platform"
    | "not_found"
    | "distro_not_found"
    | "distro_stopped"
    | "runner_missing"
    | "version_mismatch"
    | "host_key_unverified"
    | "host_key_changed"
    | "auth_failed"
    | "unreachable"
    | "invalid_config"
    | "detect_failed";
  version: string | null;
  reason: string | null;
  fix: string | null;
  capability: RuntimeSandboxCapability;
}

/**
 * How a WSL or SSH target is reached. The runner on it has no life of its own here: its link
 * starts it when it isn't running (`agent-rishi runner-link --start`), and it stops when asked to
 * over that link (`runner.shutdown`).
 */
export interface RemoteTargetAdapter {
  readonly kind: "wsl" | "ssh";
  /** Whether sessions can run there now, with the reason and the fix when not. */
  detect(target: ExecutionTarget): Promise<RemoteDetectResult>;
  /** `detect`, failing with the reason; the version of the CLI installed there. */
  prepare(target: ExecutionTarget): Promise<{ version: string }>;
  /** Drop what was kept to trust the target as it was (an SSH host's enrolled key). */
  forget?(target: ExecutionTarget): void;
  /** A link to the runner in `runnerHome`; `prepare` the target first. */
  openLink(target: ExecutionTarget, runnerHome: string, opts: { fake: boolean }): ExecLinkConfig;
}

export type TargetAdapters = Record<"wsl" | "ssh", RemoteTargetAdapter>;

/** The arguments of the CLI on a target for a link to the runner in `runnerHome`. */
export function runnerLinkArgs(kind: "wsl" | "ssh", runnerHome: string, fake: boolean): string[] {
  const home = assertSafeRemoteToken(runnerHome, "runnerHome");
  return ["runner-link", "--start", "--backend", kind, "--home", home, ...(fake ? ["--fake"] : [])];
}

/**
 * Strict whitelist for tokens that cross into `wsl.exe` or `ssh` command arguments.
 * Rejects spaces, quotes, shell metacharacters, newlines, control chars, and `..` traversal.
 */
const SAFE_REMOTE_TOKEN_RE = /^[a-zA-Z0-9._/~-]+$/;

export function assertSafeRemoteToken(value: string, field: string): string {
  if (!value || value.length > 256) {
    throw new BackendError(`Invalid ${field}: empty or too long`, "detect_failed");
  }
  if (/[\s\r\n\0'"`;|&$<>()\\!*?{}[\]]/.test(value)) {
    throw new BackendError(`Rejected unsafe characters in ${field}`, "detect_failed");
  }
  if (!SAFE_REMOTE_TOKEN_RE.test(value)) {
    throw new BackendError(`Invalid ${field} format`, "detect_failed");
  }
  if (value.split("/").includes("..")) {
    throw new BackendError(`Path traversal '..' is not allowed in ${field}`, "detect_failed");
  }
  return value;
}

/**
 * Verify major.minor compatibility between a remote runner CLI and this server.
 * Pre-1.0 versions require matching `0.minor`; 1.0+ requires matching `major`.
 */
export function isVersionCompatible(
  remoteVersion: string,
  serverVersion = AGENT_RISHI_VERSION,
): boolean {
  const parse = (v: string) => {
    const match = v.trim().match(/(\d+)\.(\d+)\.(\d+)/);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  };
  const r = parse(remoteVersion);
  const s = parse(serverVersion);
  if (!r || !s) return false;
  if (s[0] === 0) return r[0] === 0 && r[1] === s[1];
  return r[0] === s[0];
}

/**
 * Where a project's runner lives on a target:
 * `<workspace root>/<slug>--<project id>/.runner-<target id>`, its clones in `ws` there. The
 * project's own workspace root goes before the target's. The target's id keeps a target that was
 * deleted and added again, or two targets on one machine, from sharing a runner.
 */
export function remoteRunnerHome(
  target: Pick<ExecutionTarget, "id" | "workspaceRoot">,
  project: Pick<Project, "id" | "slug" | "execution">,
): string {
  const root = project.execution.workspaceRootOverride ?? target.workspaceRoot;
  const base = assertSafeRemoteToken(root.replace(/\/+$/, ""), "workspaceRoot");
  const slug = assertSafeRemoteToken(project.slug, "projectSlug");
  const folder = `${slug}--${assertSafeRemoteToken(project.id.slice(0, 8), "projectId")}`;
  return `${base}/${folder}/.runner-${assertSafeRemoteToken(target.id, "targetId")}`;
}
