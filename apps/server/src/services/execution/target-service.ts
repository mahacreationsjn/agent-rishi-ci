import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  type CreateExecutionTargetRequest,
  type DockerTargetConfig,
  ExecutionTarget,
  type ExecutionTargetTestResponse,
  type RuntimeSandboxCapability,
  type SshTargetConfig,
  type UpdateExecutionTargetRequest,
  type WslTargetConfig,
} from "@agent-rishi/contracts";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../../db/client";
import { projects, sessions, vaultItems } from "../../db/schema";
import { executionTargets } from "../../db/schema-execution";
import type { RemoteTargetAdapter } from "../../execution/remote-adapter";
import { SshBackend, validateLocalIdentityFile } from "../../execution/ssh/backend";
import { WslBackend } from "../../execution/wsl/backend";
import { badRequest, conflict, notFound } from "../errors";

export interface ExecutionTargetServiceDeps {
  db: Db;
  home: string;
  wsl?: WslBackend;
  ssh?: SshBackend;
}

const ACTIVE_SESSION_STATUSES = ["queued", "starting", "running", "waiting", "cancelling"] as const;
const SAFE_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_HOST_RE = /^[a-zA-Z0-9.-]+$/;
const SAFE_BIN_RE = /^[a-zA-Z0-9._/~-]+$/;

function validateWorkspaceRoot(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) throw badRequest("workspaceRoot cannot be empty", "invalid_workspace_root");
  const segments = trimmed.split(/[/\\]/);
  if (segments.includes("..")) {
    throw badRequest(
      "workspaceRoot cannot contain '..' path traversal segments",
      "invalid_workspace_root",
    );
  }
  const isAbsoluteUnix = trimmed.startsWith("/");
  const isHomeRelative = trimmed.startsWith("~/");
  const isWindowsDrive = /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!isAbsoluteUnix && !isHomeRelative && !isWindowsDrive) {
    throw badRequest(
      "workspaceRoot must be an absolute path or start with '~/'",
      "invalid_workspace_root",
    );
  }
  return trimmed;
}

function validateWslConfig(wsl: WslTargetConfig): WslTargetConfig {
  if (!SAFE_NAME_RE.test(wsl.distro)) {
    throw badRequest("Invalid WSL distro name", "invalid_target_config");
  }
  if (wsl.username && !SAFE_NAME_RE.test(wsl.username)) {
    throw badRequest("Invalid WSL username", "invalid_target_config");
  }
  if (!SAFE_BIN_RE.test(wsl.runnerBinary)) {
    throw badRequest("Invalid runner binary path", "invalid_target_config");
  }
  return wsl;
}

function validateSshConfig(ssh: SshTargetConfig): SshTargetConfig {
  if (!SAFE_HOST_RE.test(ssh.host)) {
    throw badRequest("Invalid SSH host", "invalid_target_config");
  }
  if (!SAFE_NAME_RE.test(ssh.username)) {
    throw badRequest("Invalid SSH username", "invalid_target_config");
  }
  if (!SAFE_BIN_RE.test(ssh.runnerBinary)) {
    throw badRequest("Invalid runner binary path", "invalid_target_config");
  }
  if (ssh.identityFile) {
    try {
      validateLocalIdentityFile(ssh.identityFile);
    } catch (err) {
      throw badRequest(
        err instanceof Error ? err.message : "Invalid identityFile path",
        "invalid_target_config",
      );
    }
  }
  return ssh;
}

type TargetRow = typeof executionTargets.$inferSelect;

function rowToTarget(row: TargetRow): ExecutionTarget {
  const cfg = row.configJson ?? {};
  return ExecutionTarget.parse({
    id: row.id,
    name: row.name,
    kind: row.kind,
    isBuiltin: row.isBuiltin,
    workspaceRoot: row.workspaceRoot,
    wsl: row.kind === "wsl" ? (cfg.wsl ?? null) : null,
    ssh: row.kind === "ssh" ? (cfg.ssh ?? null) : null,
    docker: row.kind === "docker" ? (cfg.docker ?? null) : null,
    vaultSecretId: row.vaultSecretId ?? null,
    state: row.state,
    isolationLevel: row.isolationLevel,
    sandboxCapability: row.sandboxCapability ?? null,
    lastCheckedAt: row.lastCheckedAt ?? null,
    lastError: row.lastError ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/**
 * Manages server-side `ExecutionTarget` records (`local`, `docker`, `wsl`, `ssh`).
 * Completely separate from the client-side `ServerConnection` registry.
 */
export class ExecutionTargetService {
  readonly wsl: WslBackend;
  readonly ssh: SshBackend;

  constructor(private readonly deps: ExecutionTargetServiceDeps) {
    this.wsl = deps.wsl ?? new WslBackend();
    this.ssh = deps.ssh ?? new SshBackend({ home: deps.home });
  }

  adapterFor(kind: "wsl" | "ssh"): RemoteTargetAdapter {
    return kind === "wsl" ? this.wsl : this.ssh;
  }

  /** Idempotently ensure builtin `local` and `docker` targets exist. */
  ensureBuiltins(): void {
    const now = new Date().toISOString();
    const localRoot = join(this.deps.home, "workspaces");
    this.deps.db
      .insert(executionTargets)
      .values({
        id: "local",
        name: "This machine",
        kind: "local",
        isBuiltin: true,
        workspaceRoot: localRoot,
        configJson: null,
        vaultSecretId: null,
        state: "ready",
        isolationLevel: "app_guard_only",
        sandboxCapability: null,
        lastCheckedAt: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: executionTargets.id })
      .run();

    this.deps.db
      .insert(executionTargets)
      .values({
        id: "docker",
        name: "Docker",
        kind: "docker",
        isBuiltin: true,
        workspaceRoot: "/workspace",
        configJson: null,
        vaultSecretId: null,
        state: "ready",
        isolationLevel: "container_isolation",
        sandboxCapability: null,
        lastCheckedAt: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: executionTargets.id })
      .run();
  }

  list(): ExecutionTarget[] {
    this.ensureBuiltins();
    const rows = this.deps.db.select().from(executionTargets).all();
    return rows.map(rowToTarget);
  }

  find(id: string): ExecutionTarget | null {
    this.ensureBuiltins();
    const row = this.deps.db
      .select()
      .from(executionTargets)
      .where(eq(executionTargets.id, id))
      .get();
    return row ? rowToTarget(row) : null;
  }

  get(id: string): ExecutionTarget {
    const target = this.find(id);
    if (!target) throw notFound(`Execution target not found: ${id}`);
    return target;
  }

  create(req: CreateExecutionTargetRequest): ExecutionTarget {
    this.ensureBuiltins();
    const workspaceRoot = validateWorkspaceRoot(req.workspaceRoot);
    const wsl = req.kind === "wsl" && req.wsl ? validateWslConfig(req.wsl) : null;
    const ssh = req.kind === "ssh" && req.ssh ? validateSshConfig(req.ssh) : null;
    if (req.kind === "wsl" && !wsl)
      throw badRequest("WSL config required", "invalid_target_config");
    if (req.kind === "ssh" && !ssh)
      throw badRequest("SSH config required", "invalid_target_config");

    if (req.vaultSecretId) {
      this.assertVaultItemExists(req.vaultSecretId);
    }

    const now = new Date().toISOString();
    const id = `${req.kind}-${randomUUID().slice(0, 8)}`;
    const row: typeof executionTargets.$inferInsert = {
      id,
      name: req.name.trim(),
      kind: req.kind,
      isBuiltin: false,
      workspaceRoot,
      configJson: req.kind === "wsl" ? { wsl } : { ssh },
      vaultSecretId: req.vaultSecretId ?? null,
      state: "ready",
      // Do not treat configured isolation level as verified runtime capability before probe.
      isolationLevel: "app_guard_only",
      sandboxCapability: null,
      lastCheckedAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.deps.db.insert(executionTargets).values(row).run();
    return this.get(id);
  }

  update(id: string, patch: UpdateExecutionTargetRequest): ExecutionTarget {
    const existing = this.get(id);
    const now = new Date().toISOString();

    const workspaceRoot =
      patch.workspaceRoot !== undefined
        ? validateWorkspaceRoot(patch.workspaceRoot)
        : existing.workspaceRoot;

    let wsl = existing.wsl;
    let ssh = existing.ssh;
    let docker: DockerTargetConfig | null = existing.docker;

    if (patch.wsl !== undefined) {
      if (existing.kind !== "wsl" && patch.wsl !== null) {
        throw badRequest("Cannot set WSL config on non-WSL target", "invalid_target_config");
      }
      wsl = patch.wsl ? validateWslConfig(patch.wsl) : null;
      if (existing.kind === "wsl" && !wsl) {
        throw badRequest("WSL target requires wsl configuration", "invalid_target_config");
      }
    }
    if (patch.ssh !== undefined) {
      if (existing.kind !== "ssh" && patch.ssh !== null) {
        throw badRequest("Cannot set SSH config on non-SSH target", "invalid_target_config");
      }
      ssh = patch.ssh ? validateSshConfig(patch.ssh) : null;
      if (existing.kind === "ssh" && !ssh) {
        throw badRequest("SSH target requires ssh configuration", "invalid_target_config");
      }
    }
    if (patch.docker !== undefined) {
      if (existing.kind !== "docker" && patch.docker !== null) {
        throw badRequest("Cannot set Docker config on non-Docker target", "invalid_target_config");
      }
      docker = patch.docker ?? null;
    }

    const vaultSecretId =
      patch.vaultSecretId !== undefined ? patch.vaultSecretId : existing.vaultSecretId;
    if (vaultSecretId) {
      this.assertVaultItemExists(vaultSecretId);
    }

    const configJson =
      existing.kind === "wsl"
        ? { wsl }
        : existing.kind === "ssh"
          ? { ssh }
          : existing.kind === "docker"
            ? { docker }
            : null;

    this.deps.db
      .update(executionTargets)
      .set({
        name: patch.name !== undefined ? patch.name.trim() : existing.name,
        workspaceRoot,
        configJson,
        vaultSecretId: vaultSecretId ?? null,
        updatedAt: now,
      })
      .where(eq(executionTargets.id, id))
      .run();

    // Note: updating a target never alters already-running sessions.
    return this.get(id);
  }

  remove(id: string): void {
    const existing = this.get(id);
    if (existing.isBuiltin) {
      throw badRequest("Built-in execution targets cannot be deleted", "builtin_target");
    }

    // Prevent deletion if any active (non-archived) project references this target.
    const linkedProjects = this.deps.db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.executionTargetId, id), isNull(projects.archivedAt)))
      .all();
    if (linkedProjects.length > 0) {
      throw conflict(
        `Execution target "${existing.name}" is still used by ${linkedProjects.length} project(s)`,
        "target_in_use_by_project",
      );
    }

    // Prevent deletion if any active session belongs to a project referencing this target.
    const allTargetProjects = this.deps.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.executionTargetId, id))
      .all();
    if (allTargetProjects.length > 0) {
      const projectIds = allTargetProjects.map((p) => p.id);
      const activeSessions = this.deps.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            inArray(sessions.projectId, projectIds),
            inArray(sessions.status, [...ACTIVE_SESSION_STATUSES]),
          ),
        )
        .all();
      if (activeSessions.length > 0) {
        throw conflict(
          `Execution target "${existing.name}" has ${activeSessions.length} active session(s)`,
          "target_has_active_sessions",
        );
      }
    }

    this.deps.db.delete(executionTargets).where(eq(executionTargets.id, id)).run();
  }

  /**
   * Probe target configuration and report honest runtime sandbox capability.
   */
  async test(id: string): Promise<ExecutionTargetTestResponse> {
    const target = this.get(id);
    const now = new Date().toISOString();

    if (target.vaultSecretId) {
      const item = this.deps.db
        .select({ id: vaultItems.id })
        .from(vaultItems)
        .where(eq(vaultItems.id, target.vaultSecretId))
        .get();
      if (!item) {
        const capability: RuntimeSandboxCapability = {
          status: "unsupported",
          isolationLevel: "unsupported",
          platform: "unknown",
          mechanism: null,
          limitations: ["Referenced Vault secret is missing."],
          reason: `Vault secret "${target.vaultSecretId}" was not found.`,
        };
        this.deps.db
          .update(executionTargets)
          .set({
            state: "misconfigured",
            isolationLevel: "unsupported",
            sandboxCapability: capability,
            lastCheckedAt: now,
            lastError: capability.reason,
            updatedAt: now,
          })
          .where(eq(executionTargets.id, id))
          .run();
        return {
          target: this.get(id),
          ok: false,
          reason: capability.reason,
          capability,
        };
      }
    }

    const platform =
      process.platform === "linux" || process.platform === "darwin" || process.platform === "win32"
        ? process.platform
        : "unknown";

    let capability: RuntimeSandboxCapability;
    let state: ExecutionTarget["state"] = "ready";
    let ok = true;
    let reason: string | null = null;

    if (target.kind === "docker") {
      capability = {
        status: "supported",
        isolationLevel: "container_isolation",
        platform,
        mechanism: "docker_container",
        limitations: ["Container isolation shares the host kernel (not full OS/VM isolation)."],
        reason: null,
      };
    } else if (target.kind === "local") {
      capability = {
        status: "degraded",
        isolationLevel: "app_guard_only",
        platform,
        mechanism: "app_path_guard",
        limitations: [
          "Application-level path checks only; shell/Bash commands can read outside the workspace unless an OS sandbox is enabled.",
        ],
        reason: "No OS filesystem sandbox verified for local execution.",
      };
    } else {
      const det = await this.adapterFor(target.kind).detect(target);
      capability = det.capability;
      ok = det.available;
      reason = det.reason;
      if (!det.available) {
        state =
          det.code === "unreachable"
            ? "unreachable"
            : det.code === "invalid_config" || det.code === "host_key_changed"
              ? "misconfigured"
              : "unsupported";
      } else {
        state = capability.status === "degraded" ? "degraded" : "ready";
      }
    }

    this.deps.db
      .update(executionTargets)
      .set({
        state,
        isolationLevel: capability.isolationLevel,
        sandboxCapability: capability,
        lastCheckedAt: now,
        lastError: reason,
        updatedAt: now,
      })
      .where(eq(executionTargets.id, id))
      .run();

    return {
      target: this.get(id),
      ok,
      reason,
      capability,
    };
  }

  private assertVaultItemExists(secretId: string): void {
    const item = this.deps.db
      .select({ id: vaultItems.id })
      .from(vaultItems)
      .where(eq(vaultItems.id, secretId))
      .get();
    if (!item) {
      throw badRequest(`Vault secret not found: ${secretId}`, "vault_secret_not_found");
    }
  }
}
