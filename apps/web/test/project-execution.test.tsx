import type { ExecutionTarget, Project, Session, Snapshot } from "@agent-rishi/contracts";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ProjectExecution } from "@/components/project/project-execution";
import { createMockClient } from "@/lib/api/mock";
import { renderWithClient } from "./utils";

const NOW = "2026-12-12T00:00:00.000Z";

function makeProject(overrides: Record<string, unknown> = {}): Project {
  return {
    id: "proj-1",
    name: "Demo App",
    slug: "demo-app",
    kind: "github",
    path: "/tmp/demo-app",
    github: { owner: "acme", repo: "demo-app" },
    remoteWarning: null,
    defaultProvider: "claude",
    defaultModel: "claude-sonnet-4-5",
    defaultEffort: "medium",
    autonomy: "auto",
    agentCiEnv: true,
    sandboxAgents: false,
    pinned: false,
    order: 0,
    execution: { backend: "local", targetId: "local" },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as unknown as Project;
}

function makeTargets(): ExecutionTarget[] {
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
      isolationLevel: "os_sandbox",
      sandboxCapability: {
        status: "supported",
        isolationLevel: "os_sandbox",
        platform: "linux",
        mechanism: "bubblewrap",
        limitations: [],
        reason: null,
        network: {
          mode: "unrestricted",
          status: "degraded",
          mechanism: null,
          limitations: ["Outbound network is unrestricted."],
          reason: null,
        },
        process: {
          level: "pid_namespace",
          status: "supported",
          mechanism: "bwrap --unshare-pid",
          limitations: [],
          reason: null,
        },
      },
      lastCheckedAt: NOW,
      lastError: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: "docker",
      name: "Docker Sandbox",
      kind: "docker",
      isBuiltin: true,
      workspaceRoot: "/var/lib/agent-rishi/workspaces",
      wsl: null,
      ssh: null,
      docker: { image: "agent-rishi/sandbox:latest", cpus: 2, memoryMb: 4096 },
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
      lastCheckedAt: NOW,
      lastError: null,
      createdAt: NOW,
      updatedAt: NOW,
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
      sandboxCapability: {
        status: "degraded",
        isolationLevel: "app_guard_only",
        platform: "linux",
        mechanism: null,
        limitations: [],
        reason: "bwrap unprivileged user namespaces blocked by AppArmor",
        network: {
          mode: "unrestricted",
          status: "degraded",
          mechanism: null,
          limitations: [],
          reason: null,
        },
        process: {
          level: "shared_host",
          status: "degraded",
          mechanism: null,
          limitations: [],
          reason: null,
        },
      },
      lastCheckedAt: NOW,
      lastError: null,
      createdAt: NOW,
      updatedAt: NOW,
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
        knownHostFingerprint: "SHA256:verifiedfp",
        runnerBinary: "agent-rishi",
      },
      docker: null,
      vaultSecretId: "vault-secret-should-never-render",
      state: "unreachable",
      isolationLevel: "unsupported",
      sandboxCapability: null,
      lastCheckedAt: NOW,
      lastError: "SSH connection timed out",
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];
}

function setupClient(targets: ExecutionTarget[], project: Project) {
  const client = createMockClient();
  client.executionTargets = vi.fn(async () => ({ targets }));
  client.executionBackends = vi.fn(async () => ({
    backends: [
      {
        backend: "local" as const,
        available: true,
        code: "ok" as const,
        version: null,
        reason: null,
        fix: null,
      },
      project.kind === "github"
        ? {
            backend: "docker" as const,
            available: true,
            code: "ok" as const,
            version: "29.6.1",
            reason: null,
            fix: null,
          }
        : {
            backend: "docker" as const,
            available: false,
            code: "unsupported_project" as const,
            version: "29.6.1",
            reason: "Docker sandboxes need a GitHub project",
            fix: null,
          },
    ],
  }));
  client.updateProject = vi.fn(async (_id, patch) => ({
    ...project,
    execution: {
      backend: patch.execution?.backend ?? project.execution?.backend ?? "local",
      targetId: patch.execution?.targetId ?? project.execution?.targetId,
    },
  }));
  client.testExecutionTarget = vi.fn(async (id) => {
    const found = targets.find((t) => t.id === id) ?? targets[0];
    if (!found) {
      throw new Error(`Missing target ${id}`);
    }
    return {
      target: found,
      ok: found.state === "ready" || found.state === "degraded",
      reason: found.lastError,
      capability: found.sandboxCapability ?? {
        status: "unsupported",
        isolationLevel: found.isolationLevel,
        platform: "linux",
        mechanism: null,
        limitations: [],
        reason: found.lastError,
      },
    };
  });
  return client;
}

describe("ProjectExecution", () => {
  it("renders three independent capability indicators from server data", async () => {
    const project = makeProject();
    const targets = makeTargets();
    const client = setupClient(targets, project);

    renderWithClient(<ProjectExecution project={project} />, client);

    const fsBadge = await screen.findByTestId("capability-filesystem");
    const netBadge = await screen.findByTestId("capability-network");
    const procBadge = await screen.findByTestId("capability-process");

    expect(fsBadge.textContent).toContain("OS sandbox");
    expect(fsBadge.textContent).toContain("bubblewrap");
    expect(netBadge.textContent).toContain("Unrestricted");
    expect(procBadge.textContent).toContain("PID namespace");
  });

  it("offers no target sessions can't run in, and says where they run when set to one", async () => {
    const project = makeProject();
    const targets = makeTargets();
    const client = setupClient(targets, project);

    renderWithClient(<ProjectExecution project={project} />, client);

    await screen.findByTestId("capability-filesystem");
    for (const name of ["WSL", "SSH"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    expect(screen.queryByTestId("target-not-running-notice")).toBeNull();

    const wslProject = makeProject({ execution: { backend: "wsl", targetId: "wsl-ubuntu" } });
    cleanup();
    renderWithClient(<ProjectExecution project={wslProject} />, client);

    const appGuardWarning = await screen.findByTestId("warning-app-guard-only");
    expect(appGuardWarning.textContent).toContain(
      "Application-level guard only (not OS isolation)",
    );
    expect(screen.getByTestId("target-not-running-notice").textContent).toContain(
      "Sessions run on this machine, not in this target",
    );
    const configFields = screen.getByTestId("target-config-fields");
    expect(configFields.textContent).toContain("Ubuntu");
    expect(configFields.textContent).toContain("ubuntu");

    // Switching back persists targetId + backend.
    fireEvent.click(screen.getByRole("button", { name: "Local" }));
    await waitFor(() => {
      expect(client.updateProject).toHaveBeenCalledWith("proj-1", {
        execution: { targetId: "local", backend: "local" },
      });
    });
  });

  it("shows SSH unreachable warning, unprobed capabilities, and never exposes vaultSecretId", async () => {
    const project = makeProject({ execution: { backend: "ssh", targetId: "ssh-staging" } });
    const targets = makeTargets();
    const client = setupClient(targets, project);

    renderWithClient(<ProjectExecution project={project} />, client);

    const disconnected = await screen.findByTestId("warning-disconnected");
    expect(disconnected.textContent).toContain("SSH connection timed out");
    expect(screen.getByTestId("capability-filesystem").textContent).toContain("Not probed yet");
    expect(screen.getByTestId("capability-network").textContent).toContain("Not probed yet");
    expect(screen.getByTestId("capability-process").textContent).toContain("Not probed yet");
    const configFields = screen.getByTestId("target-config-fields");
    expect(configFields.textContent).toContain("rishi@runner.internal:22");
    expect(configFields.textContent).toContain("SHA256:verifiedfp");
    expect(document.body.textContent).not.toContain("vault-secret-should-never-render");
  });

  it("shows unsupported capability warning when server reports unsupported", async () => {
    const targets = makeTargets();
    const baseLocal = targets[0];
    if (!baseLocal) throw new Error("Missing base local target");
    targets[0] = {
      ...baseLocal,
      state: "unsupported",
      isolationLevel: "unsupported",
      sandboxCapability: {
        status: "unsupported",
        isolationLevel: "unsupported",
        platform: "win32",
        mechanism: null,
        limitations: [],
        reason: "Windows filesystem sandbox not available",
        network: {
          mode: "unsupported",
          status: "unsupported",
          mechanism: null,
          limitations: [],
          reason: null,
        },
        process: {
          level: "unsupported",
          status: "unsupported",
          mechanism: null,
          limitations: [],
          reason: null,
        },
      },
    };
    const project = makeProject();
    const client = setupClient(targets, project);

    renderWithClient(<ProjectExecution project={project} />, client);

    const unsupported = await screen.findByTestId("warning-unsupported");
    expect(unsupported.textContent).toContain("Windows filesystem sandbox not available");
  });

  it("refreshes capability info when Check capabilities is clicked", async () => {
    const project = makeProject({ execution: { backend: "ssh", targetId: "ssh-staging" } });
    const targets = makeTargets();
    const client = setupClient(targets, project);

    const sshBase = targets[3];
    if (!sshBase) throw new Error("Missing base ssh target");
    const probedTarget: ExecutionTarget = {
      ...sshBase,
      state: "ready",
      isolationLevel: "os_sandbox",
      lastError: null,
      sandboxCapability: {
        status: "supported",
        isolationLevel: "os_sandbox",
        platform: "linux",
        mechanism: "bubblewrap",
        limitations: [],
        reason: null,
        network: {
          mode: "isolated",
          status: "supported",
          mechanism: "bwrap --unshare-net",
          limitations: [],
          reason: null,
        },
        process: {
          level: "pid_namespace",
          status: "supported",
          mechanism: "bwrap --unshare-pid",
          limitations: [],
          reason: null,
        },
      },
    };
    client.testExecutionTarget = vi.fn(async () => {
      if (!probedTarget.sandboxCapability) {
        throw new Error("Missing probed capability");
      }
      return {
        target: probedTarget,
        ok: true,
        reason: null,
        capability: probedTarget.sandboxCapability,
      };
    });

    renderWithClient(<ProjectExecution project={project} />, client);

    const checkBtn = await screen.findByTestId("check-capabilities-btn");
    fireEvent.click(checkBtn);

    await waitFor(() => {
      expect(client.testExecutionTarget).toHaveBeenCalledWith("ssh-staging");
      expect(screen.getByTestId("capability-filesystem").textContent).toContain("OS sandbox");
      expect(screen.getByTestId("capability-network").textContent).toContain("Isolated");
      expect(screen.getByTestId("target-health-badge").textContent).toContain("Ready");
    });
  });

  it("disables Docker for non-GitHub projects and shows reason", async () => {
    const project = makeProject({ kind: "local", github: undefined });
    const targets = makeTargets();
    const client = setupClient(targets, project);

    renderWithClient(<ProjectExecution project={project} />, client);

    const dockerRadio = (await screen.findByRole("button", {
      name: /Docker/i,
    })) as HTMLButtonElement;
    await waitFor(() => {
      expect(dockerRadio.disabled).toBe(true);
    });
    expect(screen.getByTestId("docker-unavailable-note").textContent).toContain(
      "Docker sandboxes need a GitHub project",
    );
  });

  it("shows active-sessions warning when the project has running sessions", async () => {
    const project = makeProject();
    const targets = makeTargets();
    const client = setupClient(targets, project);
    const baseGetSnapshot = client.getSnapshot.bind(client);
    client.getSnapshot = vi.fn(async () => {
      const snap = await baseGetSnapshot();
      return {
        ...snap,
        projects: [project],
        sessions: [
          {
            id: "sess-1",
            projectId: project.id,
            status: "running",
          } as Session,
        ],
      } as Snapshot;
    });

    renderWithClient(<ProjectExecution project={project} />, client);

    const activeWarn = await screen.findByTestId("active-sessions-warning");
    expect(activeWarn.textContent).toContain("1 active session currently running");
  });

  it("shows API error state when loading execution targets fails", async () => {
    const project = makeProject();
    const client = setupClient([], project);
    client.executionTargets = vi.fn(async () => {
      throw new Error("Server unreachable");
    });

    renderWithClient(<ProjectExecution project={project} />, client);

    const errBox = await screen.findByTestId("targets-error");
    expect(errBox.textContent).toContain("Server unreachable");
  });
});
