import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  CreateExecutionTargetRequest,
  DockerTargetConfig,
  ExecutionTarget,
  ExecutionTargetTestResponse,
  RuntimeSandboxCapability,
  SshTargetConfig,
  UpdateExecutionTargetRequest,
  WslTargetConfig,
} from "@agent-rishi/contracts";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../../db/client";
import { projects, sessions, vaultItems } from "../../db/schema";
import { executionTargets } from "../../db/schema-execution";
import type { TargetAdapters } from "../../execution/remote-adapter";
import { remoteRecords, sessionsOn } from "../../execution/remote-records";
import { probeDockerHardened, probeLocalRuntime } from "../../execution/sandbox-probe";
import { validateLocalIdentityFile } from "../../execution/ssh/backend";
import { targetAdapters } from "../../execution/target-adapters";
import { badRequest, conflict, notFound } from "../errors";
import { findExecutionTarget, rowToTarget, validateWorkspaceRoot } from "./target-rows";

export interface ExecutionTargetServiceDeps {
  db: Db;
  home: string;
  /** How targets are reached; the same ones their sessions use. */
  adapters?: TargetAdapters;
}

const ACTIVE_SESSION_STATUSES = ["queued", "starting", "running", "waiting", "cancelling"] as const;
const SAFE_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_HOST_RE = /^[a-zA-Z0-9.-]+$/;
const SAFE_BIN_RE = /^[a-zA-Z0-9._/~-]+$/;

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

/**
 * Manages server-side `ExecutionTarget` records (`local`, `docker`, `wsl`, `ssh`).
 * Completely separate from the client-side `ServerConnection` registry.
 */
export class ExecutionTargetService {
  private readonly adapters: TargetAdapters;

  constructor(private readonly deps: ExecutionTargetServiceDeps) {
    this.adapters = deps.adapters ?? targetAdapters(deps.home);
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
    return findExecutionTarget(this.deps.db, id);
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

    // Runners linked through the old settings are linked again (`RemoteTargets.targetChanged`).
    const updated = this.get(id);
    this.forgetHost(existing, updated);
    return updated;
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

    // Sessions stay on the target they started on, also after their project moved elsewhere.
    const here = remoteRecords(this.deps.db, id).reduce(
      (n, record) => n + sessionsOn(this.deps.db, record.runnerId),
      0,
    );
    if (here > 0) {
      throw conflict(
        `Execution target "${existing.name}" still has ${here} session(s); archive them first`,
        "target_has_sessions",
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
    this.forgetHost(existing);
  }

  /** The key enrolled for `before`'s SSH host goes with the fingerprint that vouched for it. */
  private forgetHost(before: ExecutionTarget, after?: ExecutionTarget): void {
    const was = before.ssh;
    if (!was) return;
    const same = (ssh: SshTargetConfig | null | undefined) =>
      ssh?.host === was.host &&
      ssh.port === was.port &&
      ssh.knownHostFingerprint === was.knownHostFingerprint;
    if (same(after?.ssh) || this.list().some((t) => t.id !== before.id && same(t.ssh))) return;
    this.adapters.ssh.forget?.(before);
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

    let capability: RuntimeSandboxCapability;
    let state: ExecutionTarget["state"] = "ready";
    let ok = true;
    let reason: string | null = null;

    if (target.kind === "docker") {
      capability = await probeDockerHardened();
      ok = capability.status !== "unsupported";
      reason = capability.reason;
      state = ok ? "ready" : "unsupported";
    } else if (target.kind === "local") {
      capability = probeLocalRuntime();
      reason = capability.reason;
      state = "degraded";
    } else {
      const det = await this.adapters[target.kind].detect(target);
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
