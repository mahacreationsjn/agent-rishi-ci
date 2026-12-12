import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { AGENT_RISHI_VERSION, type ExecutionTarget } from "@agent-rishi/contracts";
import { type ExecLinkConfig, execLink } from "../../runner/transport-exec";
import { type Exec, runTool } from "../../services/exec";
import { BackendError } from "../backend";
import {
  assertSafeRemoteToken,
  isVersionCompatible,
  type RemoteDetectResult,
  type RemoteProvisionSpec,
  type RemoteRunnerState,
  type RemoteTargetAdapter,
  type RemoteTargetRef,
  remoteRunnerHome,
} from "../remote-adapter";
import { verifyHostKey } from "./known-hosts";

export interface SshBackendOptions {
  home: string;
  exec?: Exec;
  command?: string;
  knownHostsFile?: string;
  serverVersion?: string;
  log?: (message: string) => void;
}

const QUICK_TIMEOUT_MS = 15_000;

/**
 * Validate a local SSH identity file path (supports Windows drive letters and valid spaces,
 * while rejecting control chars, newlines, shell metacharacters, and `..` traversal).
 * Optionally verifies file existence and read permissions on disk.
 */
export function validateLocalIdentityFile(
  identityFile: string,
  opts: { checkExists?: boolean } = {},
): string {
  const trimmed = identityFile.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new BackendError("Invalid SSH identityFile: empty or too long", "detect_failed");
  }
  // Reject ASCII control characters (0x00-0x1f, 0x7f) and newlines
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new BackendError(
        "SSH identityFile contains invalid control characters",
        "detect_failed",
      );
    }
  }
  if (/['"`;|&$<>()!*?{}[\]]/.test(trimmed)) {
    throw new BackendError("SSH identityFile contains disallowed metacharacters", "detect_failed");
  }
  if (trimmed.split(/[/\\]/).includes("..")) {
    throw new BackendError(
      "Path traversal '..' is not allowed in SSH identityFile",
      "detect_failed",
    );
  }
  if (opts.checkExists) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(trimmed);
    } catch {
      throw new BackendError(`SSH identityFile not found: ${trimmed}`, "detect_failed");
    }
    if (!st.isFile()) {
      throw new BackendError(`SSH identityFile is not a regular file: ${trimmed}`, "detect_failed");
    }
    try {
      accessSync(trimmed, constants.R_OK);
    } catch {
      throw new BackendError(`SSH identityFile is not readable: ${trimmed}`, "detect_failed");
    }
  }
  return trimmed;
}

/**
 * Format OpenSSH `-o UserKnownHostsFile=...` safely for paths with or without spaces
 * across Windows, Linux, and macOS without shell interpolation.
 */
export function formatUserKnownHostsOption(knownHostsFile: string): string {
  const trimmed = knownHostsFile.trim();
  if (!trimmed) {
    throw new BackendError("Invalid knownHostsFile: empty path", "detect_failed");
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new BackendError("knownHostsFile contains invalid control characters", "detect_failed");
    }
  }
  if (trimmed.includes('"')) {
    throw new BackendError("knownHostsFile cannot contain double quotes", "detect_failed");
  }
  return /\s/.test(trimmed) ? `UserKnownHostsFile="${trimmed}"` : `UserKnownHostsFile=${trimmed}`;
}

function parseRunnerStatusJson(stdout: string): RemoteRunnerState | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as { status?: string };
    if (parsed.status === "running") return "running";
    if (parsed.status === "stopped" || parsed.status === "stale" || parsed.status === "invalid") {
      return "stopped";
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * SSH Execution Target Adapter (`ssh -T`).
 * Connects to a remote host over stdio `ExecLinkConfig` with zero port forwarding,
 * strict host-key verification, and fixed remote runner entrypoints (no shell interpolation).
 */
export class SshBackend implements RemoteTargetAdapter {
  readonly kind = "ssh" as const;
  private readonly exec: Exec;
  private readonly command: string;
  private readonly knownHostsFile: string;
  private readonly serverVersion: string;
  private readonly refs = new Map<string, RemoteTargetRef>();
  private readonly provisioning = new Map<string, Promise<RemoteTargetRef>>();

  constructor(opts: SshBackendOptions) {
    this.exec = opts.exec ?? runTool;
    this.command = opts.command ?? "ssh";
    this.knownHostsFile = opts.knownHostsFile ?? join(opts.home, "ssh", "known_hosts");
    this.serverVersion = opts.serverVersion ?? AGENT_RISHI_VERSION;
  }

  /** Build hardened SSH argument array. Never includes passwords, tokens, or agent forwarding. */
  buildSshArgs(target: ExecutionTarget, opts: { checkIdentityExists?: boolean } = {}): string[] {
    if (target.kind !== "ssh" || !target.ssh) {
      throw new BackendError("Target is not an SSH execution target", "detect_failed");
    }
    const host = assertSafeRemoteToken(target.ssh.host, "ssh.host");
    const username = assertSafeRemoteToken(target.ssh.username, "ssh.username");
    const port = Number(target.ssh.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new BackendError("Invalid SSH port", "detect_failed");
    }

    const args = [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      formatUserKnownHostsOption(this.knownHostsFile),
      "-o",
      "ForwardAgent=no",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-p",
      String(port),
    ];

    if (target.ssh.identityFile) {
      args.push(
        "-i",
        validateLocalIdentityFile(target.ssh.identityFile, {
          checkExists: opts.checkIdentityExists,
        }),
      );
    }

    args.push(`${username}@${host}`);
    return args;
  }

  /** Fixed remote entrypoint builder; rejects any unsafe characters or traversal. */
  private remoteCommand(
    target: ExecutionTarget,
    subcommand: "--version" | "runner-link" | "runner-status" | "stop",
    runnerHome?: string,
  ): string[] {
    if (target.kind !== "ssh" || !target.ssh) {
      throw new BackendError("Target is not an SSH execution target", "detect_failed");
    }
    const runnerBin = assertSafeRemoteToken(target.ssh.runnerBinary, "ssh.runnerBinary");
    if (subcommand === "--version") {
      return [runnerBin, "--version"];
    }
    const home = assertSafeRemoteToken(runnerHome ?? "", "runnerHome");
    return [runnerBin, subcommand, "--home", home];
  }

  async detect(target: ExecutionTarget): Promise<RemoteDetectResult> {
    if (target.kind !== "ssh" || !target.ssh) {
      return {
        available: false,
        code: "invalid_config",
        version: null,
        reason: "Missing SSH configuration on target.",
        fix: "Configure SSH host, username, and knownHostFingerprint.",
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "unknown",
          mechanism: null,
          limitations: ["Missing SSH configuration."],
          reason: "Missing SSH configuration.",
        },
      };
    }

    let sshArgs: string[];
    let host: string;
    let verCmd: string[];
    try {
      assertSafeRemoteToken(target.workspaceRoot, "workspaceRoot");
      sshArgs = this.buildSshArgs(target, { checkIdentityExists: true });
      host = assertSafeRemoteToken(target.ssh.host, "ssh.host");
      verCmd = this.remoteCommand(target, "--version");
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Invalid SSH target config";
      return {
        available: false,
        code: "invalid_config",
        version: null,
        reason,
        fix: "Fix invalid SSH target configuration or missing identityFile.",
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "unknown",
          mechanism: null,
          limitations: [reason],
          reason,
        },
      };
    }

    const hostCheck = await verifyHostKey({
      exec: this.exec,
      host,
      port: target.ssh.port,
      knownHostsFile: this.knownHostsFile,
      expectedFingerprint: target.ssh.knownHostFingerprint ?? null,
    });

    if (hostCheck.status === "unreachable") {
      return {
        available: false,
        code: "unreachable",
        version: null,
        reason: `Cannot reach SSH host ${host}:${target.ssh.port}: ${hostCheck.reason}`,
        fix: "Check host address, port, and network connectivity.",
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "unknown",
          mechanism: null,
          limitations: ["SSH host unreachable."],
          reason: hostCheck.reason,
        },
      };
    }

    if (hostCheck.status === "unverified") {
      return {
        available: false,
        code: "host_key_unverified",
        version: null,
        reason: `SSH host key for ${host}:${target.ssh.port} is not verified (fingerprint: ${hostCheck.fingerprint}).`,
        fix: `Confirm fingerprint ${hostCheck.fingerprint} and save it as knownHostFingerprint before connecting.`,
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "unknown",
          mechanism: null,
          limitations: ["Host key not yet verified by user."],
          reason: `Unverified host key: ${hostCheck.fingerprint}`,
        },
      };
    }

    if (hostCheck.status === "changed") {
      return {
        available: false,
        code: "host_key_changed",
        version: null,
        reason: `SSH host key CHANGED for ${host}:${target.ssh.port}! Expected ${hostCheck.expected}, got ${hostCheck.actual}.`,
        fix: "Verify with the server administrator and explicitly re-enroll the new fingerprint.",
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "unknown",
          mechanism: null,
          limitations: ["SSH host key mismatch; connection blocked for security."],
          reason: `Host key changed (${hostCheck.actual}).`,
        },
      };
    }

    const verRes = await this.exec(this.command, [...sshArgs, ...verCmd], {
      timeoutMs: QUICK_TIMEOUT_MS,
    });
    if (verRes.code !== 0) {
      const stderr = verRes.stderr.trim();
      const isAuth = /permission denied|publickey|authentication failed/i.test(stderr);
      const isMissing = /not found|no such file|127/i.test(stderr) || verRes.code === 127;
      const code = isAuth ? "auth_failed" : isMissing ? "runner_missing" : "unreachable";
      return {
        available: false,
        code,
        version: null,
        reason: stderr || `SSH command failed (exit ${verRes.code})`,
        fix: isAuth
          ? "Verify SSH key permissions and authorized_keys on the remote host."
          : isMissing
            ? `Install agent-rishi CLI on ${host} or set ssh.runnerBinary.`
            : "Check SSH connectivity and remote shell configuration.",
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "unknown",
          mechanism: null,
          limitations: [stderr || "Remote runner check failed."],
          reason: stderr || `SSH exit ${verRes.code}`,
        },
      };
    }

    const version = verRes.stdout.trim().split(/\s+/)[0] ?? "";
    if (!isVersionCompatible(version, this.serverVersion)) {
      return {
        available: false,
        code: "version_mismatch",
        version,
        reason: `Remote SSH runner version "${version}" is incompatible with server "${this.serverVersion}".`,
        fix: `Upgrade agent-rishi on ${host} to ${this.serverVersion}.`,
        capability: {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "unknown",
          mechanism: null,
          limitations: ["Runner/server version mismatch."],
          reason: `Version mismatch (${version} vs ${this.serverVersion}).`,
        },
      };
    }

    return {
      available: true,
      code: "ok",
      version,
      reason: null,
      fix: null,
      capability: {
        status: "degraded",
        isolationLevel: "app_guard_only",
        platform: "linux",
        mechanism: "app_path_guard",
        limitations: [
          "Phase 3 SSH adapter runs with application-level path guards only; OS-level workspace sandbox is scheduled for Phase 4.",
        ],
        reason: null,
      },
    };
  }

  async prepare(target: ExecutionTarget): Promise<{ version: string }> {
    const det = await this.detect(target);
    if (!det.available || !det.version) {
      throw new BackendError(det.reason ?? "SSH target is not ready", "detect_failed");
    }
    return { version: det.version };
  }

  async provision(spec: RemoteProvisionSpec): Promise<RemoteTargetRef> {
    const existing = this.refs.get(spec.recordId);
    if (existing) return existing;

    const inflight = this.provisioning.get(spec.recordId);
    if (inflight) return inflight;

    const task = (async () => {
      await this.prepare(spec.target);
      const runnerHome = remoteRunnerHome(spec.target, spec.projectSlug, spec.projectId);
      const ref: RemoteTargetRef = {
        backend: "ssh",
        targetId: spec.target.id,
        recordId: spec.recordId,
        sessionId: spec.sessionId,
        projectId: spec.projectId,
        runnerHome,
      };
      this.refs.set(spec.recordId, ref);
      return ref;
    })();

    this.provisioning.set(spec.recordId, task);
    try {
      return await task;
    } finally {
      this.provisioning.delete(spec.recordId);
    }
  }

  openLink(target: ExecutionTarget, ref: RemoteTargetRef): ExecLinkConfig {
    const sshArgs = this.buildSshArgs(target, { checkIdentityExists: true });
    const cmd = this.remoteCommand(target, "runner-link", ref.runnerHome);
    return execLink(this.command, [...sshArgs, ...cmd]);
  }

  /**
   * Reconcile remote runner state before retrying or launching duplicate work
   * after an SSH disconnect.
   */
  async state(target: ExecutionTarget, ref: RemoteTargetRef): Promise<RemoteRunnerState> {
    let sshArgs: string[];
    try {
      sshArgs = this.buildSshArgs(target);
    } catch {
      return "unreachable";
    }
    const cmd = this.remoteCommand(target, "runner-status", ref.runnerHome);
    const res = await this.exec(this.command, [...sshArgs, ...cmd], {
      timeoutMs: QUICK_TIMEOUT_MS,
    }).catch(() => ({ code: 255, stdout: "", stderr: "unreachable" }));

    if (res.code === 255) return "unreachable";
    const parsed = parseRunnerStatusJson(res.stdout);
    if (parsed) return parsed;
    if (res.code !== 0) return "stopped";
    const out = res.stdout.trim().toLowerCase();
    if (out.includes("running")) return "running";
    if (out.includes("stopped")) return "stopped";
    return this.refs.has(ref.recordId) ? "running" : "stopped";
  }

  async start(target: ExecutionTarget, ref: RemoteTargetRef): Promise<void> {
    const current = await this.state(target, ref);
    if (current === "running") {
      this.refs.set(ref.recordId, ref);
      return;
    }
    await this.prepare(target);
    this.refs.set(ref.recordId, ref);
  }

  async stop(target: ExecutionTarget, ref: RemoteTargetRef): Promise<void> {
    const sshArgs = this.buildSshArgs(target);
    const cmd = this.remoteCommand(target, "stop", ref.runnerHome);
    await this.exec(this.command, [...sshArgs, ...cmd], {
      timeoutMs: QUICK_TIMEOUT_MS,
    }).catch(() => {});
  }

  async remove(target: ExecutionTarget, ref: RemoteTargetRef): Promise<void> {
    await this.stop(target, ref);
    this.refs.delete(ref.recordId);
  }

  list(targetId?: string): RemoteTargetRef[] {
    const all = [...this.refs.values()];
    return targetId ? all.filter((r) => r.targetId === targetId) : all;
  }
}
