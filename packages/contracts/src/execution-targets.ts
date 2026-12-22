import { z } from "zod";
import { Id, Timestamp } from "./common";

/**
 * Execution Targets & Workspace Isolation (Server -> Project Workload Runners).
 *
 * Strictly separate from `ServerConnection`: an `ExecutionTarget` defines where a project's
 * sessions execute (`local`, `docker`, `wsl`, or `ssh`) and what OS-level workspace isolation
 * guarantees are enforced there.
 */

export const ExecutionTargetKind = z.enum(["local", "docker", "wsl", "ssh"]);
export type ExecutionTargetKind = z.infer<typeof ExecutionTargetKind>;

/**
 * Honest classification of workspace filesystem isolation for an execution target:
 * - `container_isolation`: Docker container filesystem namespace + per-session volume.
 *   Note: container isolation shares the host kernel; it is NOT full VM/hypervisor isolation.
 * - `os_sandbox`: OS-level filesystem namespace/sandbox (e.g. `bwrap` on Linux/WSL, `sandbox-exec`
 *   on macOS, or a filesystem-ACL sandbox on Windows) restricting shell/terminal access
 *   to the project's workspace root.
 * - `user_acl`: Separate OS user/ACL boundary per project. Note: `chmod 700` alone is insufficient
 *   when multiple project sessions run under the same OS user.
 * - `app_guard_only`: Application-level path checks (`realpath`/prefix checks in `fs.*`, `git.*`,
 *   `pty.*`) ONLY. Does NOT stop a Bash/terminal process from reading outside the workspace, and
 *   must NEVER be represented as complete workspace isolation.
 * - `unsupported`: Runtime sandbox capability detection failed or the OS lacks a required sandbox
 *   mechanism; strict isolation cannot be guaranteed.
 */
export const WorkspaceIsolationLevel = z.enum([
  "container_isolation",
  "os_sandbox",
  "user_acl",
  "app_guard_only",
  "unsupported",
]);
export type WorkspaceIsolationLevel = z.infer<typeof WorkspaceIsolationLevel>;

/** Runtime sandbox capability detection result for a target host. */
export const SandboxCapabilityStatus = z.enum(["supported", "degraded", "unsupported"]);
export type SandboxCapabilityStatus = z.infer<typeof SandboxCapabilityStatus>;

/** Independent network isolation mode enforced for an execution target. */
export const NetworkIsolationMode = z.enum([
  "unrestricted",
  "restricted",
  "isolated",
  "unsupported",
]);
export type NetworkIsolationMode = z.infer<typeof NetworkIsolationMode>;

export const NetworkIsolationCapability = z.object({
  mode: NetworkIsolationMode,
  status: SandboxCapabilityStatus,
  mechanism: z.string().nullable().default(null),
  limitations: z.array(z.string()).default([]),
  reason: z.string().nullable().default(null),
});
export type NetworkIsolationCapability = z.infer<typeof NetworkIsolationCapability>;

/** Independent process/PID namespace isolation level enforced for an execution target. */
export const ProcessIsolationLevel = z.enum([
  "pid_namespace",
  "container_pid",
  "shared_host",
  "unsupported",
]);
export type ProcessIsolationLevel = z.infer<typeof ProcessIsolationLevel>;

export const ProcessIsolationCapability = z.object({
  level: ProcessIsolationLevel,
  status: SandboxCapabilityStatus,
  mechanism: z.string().nullable().default(null),
  limitations: z.array(z.string()).default([]),
  reason: z.string().nullable().default(null),
});
export type ProcessIsolationCapability = z.infer<typeof ProcessIsolationCapability>;

export const RuntimeSandboxCapability = z.object({
  status: SandboxCapabilityStatus,
  isolationLevel: WorkspaceIsolationLevel,
  platform: z.enum(["linux", "darwin", "win32", "unknown"]),
  mechanism: z.string().nullable().default(null),
  /** Plain-language summary of what this target cannot isolate (shown in UI/API). */
  limitations: z.array(z.string()).default([]),
  reason: z.string().nullable().default(null),
  /** Independent network isolation capability (never merged into filesystem badge). */
  network: NetworkIsolationCapability.nullable().optional(),
  /** Independent process/PID isolation capability (never merged into filesystem badge). */
  process: ProcessIsolationCapability.nullable().optional(),
});
export type RuntimeSandboxCapability = z.infer<typeof RuntimeSandboxCapability>;

/** WSL execution target configuration (Windows Server host -> WSL2 distro via `wsl.exe`). */
export const WslTargetConfig = z.object({
  distro: z.string().min(1),
  username: z.string().nullable().default(null),
  runnerBinary: z.string().min(1).default("agent-rishi"),
});
export type WslTargetConfig = z.infer<typeof WslTargetConfig>;

/**
 * SSH execution target configuration (Server -> Remote Runner over stdio `ssh -T`).
 * Uses no port forwarding (`ExecLinkConfig` only); credentials live in Server Vault.
 */
export const SshTargetConfig = z.object({
  host: z.string().min(1),
  port: z.int().min(1).max(65535).default(22),
  username: z.string().min(1),
  identityFile: z.string().nullable().default(null),
  knownHostFingerprint: z.string().nullable().default(null),
  runnerBinary: z.string().min(1).default("agent-rishi"),
});
export type SshTargetConfig = z.infer<typeof SshTargetConfig>;

export const DEFAULT_SANDBOX_DISK_GB = 20;

/** Docker execution target configuration. */
export const DockerTargetConfig = z.object({
  image: z.string().min(1).nullable().default(null),
  cpus: z.number().positive().default(2),
  memoryMb: z.int().positive().default(4096),
  /** A container whose volume holds more than this many GB is stopped. */
  diskGb: z.int().min(1).max(10_000).default(DEFAULT_SANDBOX_DISK_GB),
});
export type DockerTargetConfig = z.infer<typeof DockerTargetConfig>;

export const ExecutionTargetState = z.enum([
  "ready",
  "degraded",
  "unreachable",
  "misconfigured",
  "unsupported",
]);
export type ExecutionTargetState = z.infer<typeof ExecutionTargetState>;

/**
 * One Execution Target registered on an Agent Rishi Server (`execution_targets` table in Phase 2).
 * Builtin targets (`id = "local"`, `id = "docker"`) exist by default for backward compatibility.
 */
export const ExecutionTarget = z
  .object({
    id: Id,
    name: z.string().min(1).max(80),
    kind: ExecutionTargetKind,
    isBuiltin: z.boolean().default(false),
    /** Base directory on the target host under which `<projectSlug>--<id>` roots are isolated. */
    workspaceRoot: z.string().min(1),
    wsl: WslTargetConfig.nullable().default(null),
    ssh: SshTargetConfig.nullable().default(null),
    docker: DockerTargetConfig.nullable().default(null),
    /** Reference to Server Vault item (`vault_items.id`); never a raw secret. */
    vaultSecretId: Id.nullable().default(null),
    state: ExecutionTargetState.default("ready"),
    isolationLevel: WorkspaceIsolationLevel.default("app_guard_only"),
    sandboxCapability: RuntimeSandboxCapability.nullable().default(null),
    lastCheckedAt: Timestamp.nullable().default(null),
    lastError: z.string().nullable().default(null),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .superRefine((val, ctx) => {
    if (val.kind === "wsl" && !val.wsl) {
      ctx.addIssue({
        code: "custom",
        path: ["wsl"],
        message: "wsl execution target requires wsl configuration",
      });
    }
    if (val.kind === "ssh" && !val.ssh) {
      ctx.addIssue({
        code: "custom",
        path: ["ssh"],
        message: "ssh execution target requires ssh configuration",
      });
    }
  });
export type ExecutionTarget = z.infer<typeof ExecutionTarget>;

/**
 * Strict invariant check between `ProjectExecution` and its resolved `ExecutionTarget`.
 * Prevents split-brain states such as `backend = "docker"` paired with a `"wsl"` target.
 */
export function validateProjectExecutionInvariant(
  execution: { backend: ExecutionTargetKind; targetId?: string },
  target: Pick<ExecutionTarget, "id" | "kind">,
): { ok: true; targetId: string; backend: ExecutionTargetKind } | { ok: false; reason: string } {
  const targetId = execution.targetId ?? execution.backend;
  if (target.id !== targetId) {
    return {
      ok: false,
      reason: `Project targetId "${targetId}" does not match target "${target.id}"`,
    };
  }
  if (execution.backend !== target.kind) {
    return {
      ok: false,
      reason: `Project backend "${execution.backend}" does not match target kind "${target.kind}"`,
    };
  }
  return { ok: true, targetId: target.id, backend: target.kind };
}

/** `POST /api/execution/targets`: register a new `wsl` or `ssh` execution target. */
export const CreateExecutionTargetRequest = z
  .object({
    name: z.string().trim().min(1).max(80),
    kind: z.enum(["wsl", "ssh"]),
    workspaceRoot: z.string().trim().min(1),
    wsl: WslTargetConfig.nullable().optional(),
    ssh: SshTargetConfig.nullable().optional(),
    vaultSecretId: Id.nullable().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.kind === "wsl" && !val.wsl) {
      ctx.addIssue({ code: "custom", path: ["wsl"], message: "wsl target requires wsl config" });
    }
    if (val.kind === "ssh" && !val.ssh) {
      ctx.addIssue({ code: "custom", path: ["ssh"], message: "ssh target requires ssh config" });
    }
  });
export type CreateExecutionTargetRequest = z.infer<typeof CreateExecutionTargetRequest>;

/** `PATCH /api/execution/targets/:id`: update a target's name, workspace root, or config. */
export const UpdateExecutionTargetRequest = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  workspaceRoot: z.string().trim().min(1).optional(),
  wsl: WslTargetConfig.nullable().optional(),
  ssh: SshTargetConfig.nullable().optional(),
  docker: DockerTargetConfig.nullable().optional(),
  vaultSecretId: Id.nullable().optional(),
});
export type UpdateExecutionTargetRequest = z.infer<typeof UpdateExecutionTargetRequest>;

export const ExecutionTargetsResponse = z.object({
  targets: z.array(ExecutionTarget),
});
export type ExecutionTargetsResponse = z.infer<typeof ExecutionTargetsResponse>;

export const ExecutionTargetResponse = z.object({
  target: ExecutionTarget,
});
export type ExecutionTargetResponse = z.infer<typeof ExecutionTargetResponse>;

export const ExecutionTargetTestResponse = z.object({
  target: ExecutionTarget,
  ok: z.boolean(),
  reason: z.string().nullable(),
  capability: RuntimeSandboxCapability,
});
export type ExecutionTargetTestResponse = z.infer<typeof ExecutionTargetTestResponse>;

export const WslDistroDiscoveryItem = z.object({
  name: z.string().min(1),
  state: z.string(),
  version: z.number(),
  isDefault: z.boolean(),
});
export type WslDistroDiscoveryItem = z.infer<typeof WslDistroDiscoveryItem>;

export const WslDiscoveryResponse = z.object({
  supported: z.boolean(),
  distros: z.array(WslDistroDiscoveryItem),
  reason: z.string().nullable(),
});
export type WslDiscoveryResponse = z.infer<typeof WslDiscoveryResponse>;

export const ScanSshFingerprintRequest = z.object({
  host: z.string().trim().min(1),
  port: z.int().min(1).max(65535).default(22),
});
export type ScanSshFingerprintRequest = z.infer<typeof ScanSshFingerprintRequest>;

export const ScanSshFingerprintResponse = z.object({
  ok: z.boolean(),
  fingerprint: z.string().nullable(),
  keyType: z.string().nullable(),
  error: z.string().nullable(),
});
export type ScanSshFingerprintResponse = z.infer<typeof ScanSshFingerprintResponse>;
