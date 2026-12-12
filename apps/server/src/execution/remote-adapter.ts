import {
  AGENT_RISHI_VERSION,
  type ExecutionTarget,
  type RuntimeSandboxCapability,
} from "@agent-rishi/contracts";
import type { ExecLinkConfig } from "../runner/transport-exec";
import { BackendError } from "./backend";

export interface RemoteTargetRef {
  backend: "wsl" | "ssh";
  targetId: string;
  recordId: string;
  sessionId: string;
  projectId: string;
  runnerHome: string;
}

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

export interface RemoteProvisionSpec {
  target: ExecutionTarget;
  recordId: string;
  sessionId: string;
  projectId: string;
  projectSlug: string;
}

export type RemoteRunnerState = "running" | "stopped" | "unreachable" | "missing";

export interface RemoteTargetAdapter {
  readonly kind: "wsl" | "ssh";
  detect(target: ExecutionTarget): Promise<RemoteDetectResult>;
  prepare(target: ExecutionTarget): Promise<{ version: string }>;
  provision(spec: RemoteProvisionSpec): Promise<RemoteTargetRef>;
  openLink(target: ExecutionTarget, ref: RemoteTargetRef): ExecLinkConfig;
  state(target: ExecutionTarget, ref: RemoteTargetRef): Promise<RemoteRunnerState>;
  start(target: ExecutionTarget, ref: RemoteTargetRef): Promise<void>;
  stop(target: ExecutionTarget, ref: RemoteTargetRef): Promise<void>;
  remove(target: ExecutionTarget, ref: RemoteTargetRef): Promise<void>;
  list(targetId?: string): RemoteTargetRef[];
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

/** Build the deterministic per-project, per-target isolated workspace root. */
export function projectWorkspaceRoot(
  target: ExecutionTarget,
  projectSlug: string,
  projectId: string,
): string {
  const safeSlug = assertSafeRemoteToken(projectSlug, "projectSlug");
  const safeId = assertSafeRemoteToken(projectId.slice(0, 8), "projectId");
  const base = assertSafeRemoteToken(target.workspaceRoot.replace(/\/+$/, ""), "workspaceRoot");
  return `${base}/${safeSlug}--${safeId}`;
}

/** Build the deterministic per-project, per-target runner home path. */
export function remoteRunnerHome(
  target: ExecutionTarget,
  projectSlug: string,
  projectId: string,
): string {
  return `${projectWorkspaceRoot(target, projectSlug, projectId)}/.runner`;
}
