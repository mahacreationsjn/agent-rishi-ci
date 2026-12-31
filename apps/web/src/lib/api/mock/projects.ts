import {
  type BackendStatus,
  type ExecutionTarget,
  isActiveSession,
  type Project,
} from "@agent-rishi/contracts";
import type { AgentRishiClient } from "../client";
import { ApiRequestError } from "../http";
import { defaultFactoryLimits } from "./fixtures/ops";
import { uid } from "./live";
import type { MockWorld } from "./world";

type MockProjectApi = Pick<
  AgentRishiClient,
  | "createProject"
  | "updateProject"
  | "executionBackends"
  | "executionTargets"
  | "createExecutionTarget"
  | "updateExecutionTarget"
  | "deleteExecutionTarget"
  | "testExecutionTarget"
  | "discoverWslDistros"
  | "scanSshFingerprint"
  | "reorderProjects"
  | "refreshProject"
  | "disconnectGithub"
  | "archiveProject"
>;

const NOT_GITHUB =
  "Docker sandboxes need a GitHub project: each container clones the repository from GitHub";

/** The mock machine has Docker; a local project still can't use it. */
function mockBackends(project?: Project): BackendStatus[] {
  const docker: BackendStatus = {
    backend: "docker",
    available: true,
    code: "ok",
    version: "29.6.1",
    reason: null,
    fix: null,
  };
  return [
    { backend: "local", available: true, code: "ok", version: null, reason: null, fix: null },
    project && project.kind !== "github"
      ? { ...docker, available: false, code: "unsupported_project", reason: NOT_GITHUB }
      : docker,
  ];
}

function mockTargets(): ExecutionTarget[] {
  const now = "2026-12-12T00:00:00.000Z";
  return [
    {
      id: "local",
      name: "Local Host",
      kind: "local",
      isBuiltin: true,
      workspaceRoot: "/home/dev/workspaces",
      wsl: null,
      ssh: null,
      docker: null,
      vaultSecretId: null,
      state: "ready",
      isolationLevel: "app_guard_only",
      sandboxCapability: {
        status: "degraded",
        isolationLevel: "app_guard_only",
        platform: "linux",
        mechanism: "app_path_guard",
        limitations: ["Application-level path checks only."],
        reason: "Sessions on this machine don't run in an OS sandbox.",
        network: {
          mode: "unrestricted",
          status: "supported",
          mechanism: "host_network",
          limitations: ["Outbound network is unrestricted."],
          reason: null,
        },
        process: {
          level: "shared_host",
          status: "degraded",
          mechanism: null,
          limitations: ["Processes share the host PID namespace."],
          reason: null,
        },
      },
      lastCheckedAt: now,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "docker",
      name: "Docker Sandbox",
      kind: "docker",
      isBuiltin: true,
      workspaceRoot: "/var/lib/agent-rishi/workspaces",
      wsl: null,
      ssh: null,
      docker: { image: "agent-rishi/sandbox:latest", cpus: 2, memoryMb: 4096, diskGb: 20 },
      vaultSecretId: null,
      state: "ready",
      isolationLevel: "container_isolation",
      sandboxCapability: {
        status: "supported",
        isolationLevel: "container_isolation",
        platform: "linux",
        mechanism: "docker-container",
        limitations: ["Shares the host kernel; not a full VM boundary."],
        reason: null,
        network: {
          mode: "restricted",
          status: "supported",
          mechanism: "docker-bridge",
          limitations: [],
          reason: null,
        },
        process: {
          level: "container_pid",
          status: "supported",
          mechanism: "docker-pid-ns",
          limitations: [],
          reason: null,
        },
      },
      lastCheckedAt: now,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "wsl-ubuntu",
      name: "WSL2 Ubuntu",
      kind: "wsl",
      isBuiltin: false,
      workspaceRoot: "/home/ubuntu/workspaces",
      wsl: { distro: "Ubuntu", username: "ubuntu", runnerBinary: "agent-rishi" },
      ssh: null,
      docker: null,
      vaultSecretId: null,
      state: "ready",
      isolationLevel: "app_guard_only",
      sandboxCapability: null,
      lastCheckedAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "ssh-staging",
      name: "Remote SSH Runner",
      kind: "ssh",
      isBuiltin: false,
      workspaceRoot: "/srv/agent-rishi/workspaces",
      wsl: null,
      ssh: {
        host: "runner.internal",
        port: 22,
        username: "rishi",
        identityFile: null,
        knownHostFingerprint: "SHA256:mockfingerprint",
        runnerBinary: "agent-rishi",
      },
      docker: null,
      vaultSecretId: null,
      state: "unreachable",
      isolationLevel: "app_guard_only",
      sandboxCapability: null,
      lastCheckedAt: now,
      lastError: "Connection timed out",
      createdAt: now,
      updatedAt: now,
    },
  ];
}

const later = <T>(value: T, ms: number): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(structuredClone(value)), ms));

/** Projects in the mock: add, update (and pin), reorder. Mirrors the server's validation. */
export function mockProjectApi(world: MockWorld): MockProjectApi {
  let targets = mockTargets();
  const find = (id: string) => {
    const project = world.snapshot.projects.find((p) => p.id === id);
    if (!project) throw new ApiRequestError(404, "project_not_found", `No project ${id}`);
    return project;
  };

  return {
    async createProject(input) {
      const { source } = input;
      const path =
        source.type === "local"
          ? source.path
          : `C:\\Users\\QR-Dev\\Code\\${source.url
              .split("/")
              .at(-1)
              ?.replace(/\.git$/, "")}`;
      const name = input.name ?? path.split("\\").at(-1) ?? "project";
      const now = new Date().toISOString();
      const project: Project = {
        id: uid("p"),
        kind: "local",
        name,
        slug:
          name
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .slice(0, 40) || "project",
        path,
        isGitRepo: true,
        defaultBranch: "main",
        defaultProvider: null,
        defaultModel: null,
        defaultEffort: null,
        autonomy: null,
        autonomyMode: "assisted",
        visionPath: ".agent-rishi/VISION.md",
        factoryLimits: defaultFactoryLimits,
        killSwitch: false,
        timezone: null,
        agentCiEnv: true,
        sandboxAgents: false,
        keepDefaultBranchUpdated: false,
        execution: { backend: "local" },
        pinned: false,
        sortOrder: Math.max(-1, ...world.snapshot.projects.map((p) => p.sortOrder)) + 1,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      };
      world.emitDomain({ type: "project.created", sessionId: null, payload: { project } });
      return later(
        {
          project,
          detected: {
            isGitRepo: true,
            gitRoot: path,
            remoteUrl: null,
            github: null,
            defaultBranch: "main",
            currentBranch: "main",
            packageManager: "pnpm" as const,
            suggestedSetupCommands: ["pnpm install"],
          },
        },
        400,
      );
    },

    async executionBackends({ projectId } = {}) {
      return later({ backends: mockBackends(projectId ? find(projectId) : undefined) }, 120);
    },

    async executionTargets() {
      return later({ targets }, 80);
    },

    async createExecutionTarget(input) {
      const now = new Date().toISOString();
      const target: ExecutionTarget = {
        id: uid("target"),
        name: input.name,
        kind: input.kind,
        isBuiltin: false,
        workspaceRoot: input.workspaceRoot,
        wsl: input.kind === "wsl" ? (input.wsl ?? null) : null,
        ssh: input.kind === "ssh" ? (input.ssh ?? null) : null,
        docker: null,
        vaultSecretId: input.vaultSecretId ?? null,
        state: "ready",
        isolationLevel: "app_guard_only",
        sandboxCapability: null,
        lastCheckedAt: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
      targets = [...targets, target];
      return later({ target }, 80);
    },

    async updateExecutionTarget(id, patch) {
      const existing = targets.find((t) => t.id === id);
      if (!existing) {
        throw new ApiRequestError(404, "not_found", `Execution target "${id}" not found`);
      }
      const updated: ExecutionTarget = {
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.workspaceRoot !== undefined ? { workspaceRoot: patch.workspaceRoot } : {}),
        ...(patch.wsl !== undefined ? { wsl: patch.wsl } : {}),
        ...(patch.ssh !== undefined ? { ssh: patch.ssh } : {}),
        ...(patch.docker !== undefined ? { docker: patch.docker } : {}),
        ...(patch.vaultSecretId !== undefined ? { vaultSecretId: patch.vaultSecretId } : {}),
        updatedAt: new Date().toISOString(),
      };
      targets = targets.map((t) => (t.id === id ? updated : t));
      return later({ target: updated }, 80);
    },

    async deleteExecutionTarget(id) {
      const existing = targets.find((t) => t.id === id);
      if (!existing) {
        throw new ApiRequestError(404, "not_found", `Execution target "${id}" not found`);
      }
      if (existing.isBuiltin) {
        throw new ApiRequestError(400, "builtin_target", "Built-in targets cannot be deleted");
      }
      targets = targets.filter((t) => t.id !== id);
      return later({ ok: true }, 80);
    },

    async testExecutionTarget(id) {
      const target = targets.find((t) => t.id === id);
      if (!target) {
        throw new ApiRequestError(404, "not_found", `Execution target "${id}" not found`);
      }
      return later(
        {
          target,
          ok: target.state === "ready" || target.state === "degraded",
          reason: target.lastError,
          capability: target.sandboxCapability ?? {
            status: "unsupported",
            isolationLevel: target.isolationLevel,
            platform: "linux",
            mechanism: null,
            limitations: [],
            reason: target.lastError,
          },
        },
        100,
      );
    },

    async discoverWslDistros() {
      return later(
        {
          supported: true,
          distros: [
            { name: "Ubuntu", state: "Running", version: 2, isDefault: true },
            { name: "Debian", state: "Stopped", version: 2, isDefault: false },
          ],
          reason: null,
        },
        80,
      );
    },

    async scanSshFingerprint(input) {
      return later(
        {
          ok: true,
          fingerprint: `SHA256:mock-${input.host}`,
          keyType: "ssh-ed25519",
          error: null,
        },
        80,
      );
    },

    async updateProject(id, patch) {
      if (patch.execution?.backend === "docker" && find(id).kind !== "github") {
        throw new ApiRequestError(400, "backend_unavailable", NOT_GITHUB);
      }
      const project = {
        ...find(id),
        ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
        updatedAt: new Date().toISOString(),
      } as Project;
      world.emitDomain({ type: "project.updated", sessionId: null, payload: { project } });
      return later(project, 80);
    },

    async reorderProjects(projectIds) {
      const active = world.snapshot.projects.map((p) => p.id);
      const unique = new Set(projectIds);
      if (
        unique.size !== projectIds.length ||
        unique.size !== active.length ||
        active.some((id) => !unique.has(id))
      ) {
        throw new ApiRequestError(
          400,
          "invalid_order",
          "The order must list every active project exactly once",
        );
      }
      world.emitDomain({ type: "projects.reordered", sessionId: null, payload: { projectIds } });
      return later(world.snapshot.projects, 80);
    },

    // The mock has no folders to look at: every check finds the project as it is.
    async refreshProject(id) {
      const project = find(id);
      const message =
        project.kind === "github"
          ? project.remoteWarning
            ? `This folder has no GitHub remote on origin any more; GitHub features still use ${project.github.owner}/${project.github.repo}`
            : `Connected to ${project.github.owner}/${project.github.repo}`
          : "Still no GitHub remote on origin";
      const outcome = project.remoteWarning?.code ?? "unchanged";
      return later({ project, outcome, changed: false, message, detected: null }, 300);
    },

    async disconnectGithub(id) {
      const current = find(id);
      if (current.kind !== "github") {
        throw new ApiRequestError(409, "not_a_github_project", `${current.name} is not on GitHub`);
      }
      const { github: _github, remoteWarning: _warning, ...rest } = current;
      const project: Project = { ...rest, kind: "local", updatedAt: new Date().toISOString() };
      world.emitDomain({ type: "project.updated", sessionId: null, payload: { project } });
      return later({ project }, 80);
    },

    async archiveProject(id) {
      const { id: projectId } = find(id);
      // As the server does: refused while a session of the project is working or about to.
      if (world.snapshot.sessions.some((s) => s.projectId === projectId && isActiveSession(s))) {
        throw new ApiRequestError(
          409,
          "project_has_active_sessions",
          "Sessions of this project are still working or waiting to start. Stop them first.",
        );
      }
      world.emitDomain({ type: "project.archived", sessionId: null, payload: { projectId } });
      return later(undefined, 80);
    },
  };
}
