import { describe, expect, it } from "vitest";
import {
  ExecutionTarget,
  ProjectExecution,
  RuntimeSandboxCapability,
  resolveProjectExecutionTargetId,
  validateProjectExecutionInvariant,
  WorkspaceIsolationLevel,
} from "../src";

const NOW = "2026-12-12T08:00:00.000Z";

describe("ExecutionTarget & WorkspaceIsolation contracts", () => {
  it("parses local, docker, wsl, and ssh execution targets", () => {
    const local = ExecutionTarget.parse({
      id: "local",
      name: "This machine",
      kind: "local",
      isBuiltin: true,
      workspaceRoot: "/home/qr-dev/.agent-rishi/workspaces",
      isolationLevel: "app_guard_only",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(local.state).toBe("ready");

    const docker = ExecutionTarget.parse({
      id: "docker",
      name: "Docker",
      kind: "docker",
      isBuiltin: true,
      workspaceRoot: "/workspace",
      isolationLevel: "container_isolation",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(docker.isolationLevel).toBe("container_isolation");

    const wsl = ExecutionTarget.parse({
      id: "wsl-ubuntu",
      name: "WSL Ubuntu 24.04",
      kind: "wsl",
      workspaceRoot: "/home/qr-dev/.agent-rishi/workspaces",
      wsl: { distro: "Ubuntu-24.04" },
      isolationLevel: "os_sandbox",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(wsl.wsl?.runnerBinary).toBe("agent-rishi");

    const ssh = ExecutionTarget.parse({
      id: "ssh-dev",
      name: "Remote Dev",
      kind: "ssh",
      workspaceRoot: "/srv/agent-rishi/workspaces",
      ssh: { host: "dev.internal", username: "agent" },
      isolationLevel: "user_acl",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(ssh.ssh?.port).toBe(22);
  });

  it("supports explicit unsupported sandbox capability state and isolation levels", () => {
    for (const level of [
      "container_isolation",
      "os_sandbox",
      "user_acl",
      "app_guard_only",
      "unsupported",
    ]) {
      expect(WorkspaceIsolationLevel.parse(level)).toBe(level);
    }

    const cap = RuntimeSandboxCapability.parse({
      status: "unsupported",
      isolationLevel: "unsupported",
      platform: "win32",
      limitations: [
        "Restricted Token and Job Object alone do not enforce filesystem sandbox boundaries.",
      ],
      reason: "No OS filesystem sandbox available on this host.",
    });
    expect(cap.status).toBe("unsupported");
    expect(cap.limitations).toHaveLength(1);
  });

  it("rejects wsl/ssh targets missing required sub-config", () => {
    expect(
      ExecutionTarget.safeParse({
        id: "bad-wsl",
        name: "Missing WSL",
        kind: "wsl",
        workspaceRoot: "/tmp/ws",
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);

    expect(
      ExecutionTarget.safeParse({
        id: "bad-ssh",
        name: "Missing SSH",
        kind: "ssh",
        workspaceRoot: "/tmp/ws",
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);
  });

  it("preserves backward compatibility for legacy ProjectExecution payloads", () => {
    const empty = ProjectExecution.parse({});
    expect(empty.backend).toBe("local");
    expect(resolveProjectExecutionTargetId(empty)).toBe("local");

    const legacyDocker = ProjectExecution.parse({ backend: "docker" });
    expect(legacyDocker.backend).toBe("docker");
    expect(resolveProjectExecutionTargetId(legacyDocker)).toBe("docker");

    const explicitWsl = ProjectExecution.parse({
      backend: "wsl",
      targetId: "wsl-ubuntu",
      workspaceRootOverride: "/home/qr-dev/clean-ws",
    });
    expect(resolveProjectExecutionTargetId(explicitWsl)).toBe("wsl-ubuntu");
    expect(explicitWsl.backend).toBe("wsl");
    expect(explicitWsl.workspaceRootOverride).toBe("/home/qr-dev/clean-ws");
  });

  it("enforces strict invariant between ProjectExecution and ExecutionTarget", () => {
    expect(
      validateProjectExecutionInvariant(
        { backend: "wsl", targetId: "wsl-ubuntu" },
        { id: "wsl-ubuntu", kind: "wsl" },
      ),
    ).toEqual({ ok: true, targetId: "wsl-ubuntu", backend: "wsl" });

    const kindMismatch = validateProjectExecutionInvariant(
      { backend: "docker", targetId: "wsl-ubuntu" },
      { id: "wsl-ubuntu", kind: "wsl" },
    );
    expect(kindMismatch.ok).toBe(false);

    const idMismatch = validateProjectExecutionInvariant(
      { backend: "wsl", targetId: "wsl-other" },
      { id: "wsl-ubuntu", kind: "wsl" },
    );
    expect(idMismatch.ok).toBe(false);
  });
});
