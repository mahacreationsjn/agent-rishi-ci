import type { ExecutionTarget, VaultItem } from "@agent-rishi/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ExecutionTargetsSettings } from "@/components/settings/execution-targets-settings";
import { createMockClient } from "@/lib/api/mock";
import { renderWithClient } from "./utils";

const NOW = "2026-12-12T00:00:00.000Z";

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
      state: "degraded",
      isolationLevel: "app_guard_only",
      sandboxCapability: null,
      lastCheckedAt: null,
      lastError: "bwrap AppArmor restricted",
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];
}

function setupClient(initialTargets: ExecutionTarget[]) {
  const client = createMockClient();
  let targets = [...initialTargets];
  client.executionTargets = vi.fn(async () => ({ targets }));
  client.vault.items = vi.fn(async () => [
    {
      id: "vault-ssh-key",
      name: "prod-ssh-passphrase",
      kind: "secret",
      createdAt: NOW,
      updatedAt: NOW,
    } as unknown as VaultItem,
  ]);
  client.createExecutionTarget = vi.fn(async (input) => {
    const created: ExecutionTarget = {
      id: `target-${targets.length + 1}`,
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
      createdAt: NOW,
      updatedAt: NOW,
    };
    targets = [...targets, created];
    return { target: created };
  });
  client.updateExecutionTarget = vi.fn(async (id, patch) => {
    const found = targets.find((t) => t.id === id);
    if (!found) throw new Error("Not found");
    const updated: ExecutionTarget = {
      ...found,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.workspaceRoot !== undefined ? { workspaceRoot: patch.workspaceRoot } : {}),
      ...(patch.wsl !== undefined ? { wsl: patch.wsl } : {}),
      ...(patch.ssh !== undefined ? { ssh: patch.ssh } : {}),
      updatedAt: NOW,
    };
    targets = targets.map((t) => (t.id === id ? updated : t));
    return { target: updated };
  });
  client.deleteExecutionTarget = vi.fn(async (id) => {
    targets = targets.filter((t) => t.id !== id);
    return { ok: true };
  });
  client.testExecutionTarget = vi.fn(async (id) => {
    const found = targets.find((t) => t.id === id);
    if (!found) throw new Error("Not found");
    const probed: ExecutionTarget = {
      ...found,
      state: "ready",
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
    targets = targets.map((t) => (t.id === id ? probed : t));
    if (!probed.sandboxCapability) throw new Error("Missing capability");
    return {
      target: probed,
      ok: true,
      reason: null,
      capability: probed.sandboxCapability,
    };
  });
  return client;
}

describe("ExecutionTargetsSettings", () => {
  it("lists built-in and custom targets with capability badges and protects built-in from deletion", async () => {
    const client = setupClient(makeTargets());
    renderWithClient(<ExecutionTargetsSettings />, client);

    const localRow = await screen.findByTestId("execution-target-row-local");
    const wslRow = await screen.findByTestId("execution-target-row-wsl-ubuntu");

    expect(localRow.textContent).toContain("Local Host");
    expect(localRow.textContent).toContain("Built-in");
    expect(localRow.textContent).toContain("OS sandbox");
    expect(localRow.textContent).not.toContain("os_sandbox");
    expect(screen.queryByTestId("delete-target-local")).toBeNull();

    expect(wslRow.textContent).toContain("WSL2 Ubuntu");
    expect(wslRow.textContent).toContain("Not checked yet");
    expect(screen.getByRole("button", { name: "Delete WSL2 Ubuntu" })).toBeTruthy();
  });

  it("creates a new WSL execution target", async () => {
    const client = setupClient(makeTargets());
    renderWithClient(<ExecutionTargetsSettings />, client);

    fireEvent.click(await screen.findByTestId("add-execution-target-btn"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "WSL2 Debian" } });
    fireEvent.change(screen.getByLabelText("Workspace root"), {
      target: { value: "/home/debian/workspaces" },
    });
    fireEvent.change(screen.getByLabelText("Distro"), { target: { value: "Debian" } });
    fireEvent.submit(screen.getByTestId("create-target-form"));

    await waitFor(() => {
      expect(client.createExecutionTarget).toHaveBeenCalledWith({
        name: "WSL2 Debian",
        kind: "wsl",
        workspaceRoot: "/home/debian/workspaces",
        wsl: { distro: "Debian", username: null, runnerBinary: "agent-rishi" },
      });
    });
  });

  it("creates a new SSH target with Vault credential reference", async () => {
    const client = setupClient(makeTargets());
    renderWithClient(<ExecutionTargetsSettings />, client);

    fireEvent.click(await screen.findByTestId("add-execution-target-btn"));
    fireEvent.click(screen.getByRole("button", { name: "SSH" }));

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Prod SSH" } });
    fireEvent.change(screen.getByLabelText("Workspace root"), {
      target: { value: "/srv/workspaces" },
    });
    fireEvent.change(screen.getByLabelText("Host"), { target: { value: "10.0.0.5" } });
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "runner" } });
    fireEvent.change(screen.getByLabelText("Known host fingerprint"), {
      target: { value: "SHA256:prod" },
    });
    await screen.findByRole("option", { name: "prod-ssh-passphrase" });
    fireEvent.change(screen.getByLabelText("Vault credential (optional)"), {
      target: { value: "vault-ssh-key" },
    });

    fireEvent.submit(screen.getByTestId("create-target-form"));

    await waitFor(() => {
      expect(client.createExecutionTarget).toHaveBeenCalledWith({
        name: "Prod SSH",
        kind: "ssh",
        workspaceRoot: "/srv/workspaces",
        ssh: {
          host: "10.0.0.5",
          port: 22,
          username: "runner",
          identityFile: null,
          knownHostFingerprint: "SHA256:prod",
          runnerBinary: "agent-rishi",
        },
        vaultSecretId: "vault-ssh-key",
      });
    });
  });

  it("edits an existing target and tests capabilities", async () => {
    const client = setupClient(makeTargets());
    renderWithClient(<ExecutionTargetsSettings />, client);

    fireEvent.click(await screen.findByTestId("edit-target-wsl-ubuntu"));
    fireEvent.change(screen.getByLabelText("Workspace root"), {
      target: { value: "/home/ubuntu/new-root" },
    });
    fireEvent.submit(screen.getByTestId("edit-target-form-wsl-ubuntu"));

    await waitFor(() => {
      expect(client.updateExecutionTarget).toHaveBeenCalledWith("wsl-ubuntu", {
        name: "WSL2 Ubuntu",
        workspaceRoot: "/home/ubuntu/new-root",
        wsl: { distro: "Ubuntu", username: "ubuntu", runnerBinary: "agent-rishi" },
      });
    });

    fireEvent.click(screen.getByTestId("test-target-wsl-ubuntu"));
    await waitFor(() => {
      expect(client.testExecutionTarget).toHaveBeenCalledWith("wsl-ubuntu");
      expect(screen.getByTestId("execution-target-row-wsl-ubuntu").textContent).toContain(
        "OS sandbox",
      );
    });
  });

  it("sets how much disk a container may use", async () => {
    const docker: ExecutionTarget = {
      ...(makeTargets()[0] as ExecutionTarget),
      id: "docker",
      name: "Docker",
      kind: "docker",
      isBuiltin: true,
      workspaceRoot: "/workspace",
      wsl: null,
      ssh: null,
      docker: null,
    };
    const client = setupClient([docker]);
    renderWithClient(<ExecutionTargetsSettings />, client);

    fireEvent.click(await screen.findByTestId("edit-target-docker"));
    const limit = screen.getByLabelText("Disk limit per container (GB)");
    expect((limit as HTMLInputElement).value).toBe("20");
    fireEvent.change(limit, { target: { value: "50" } });
    fireEvent.submit(screen.getByTestId("edit-target-form-docker"));

    await waitFor(() => {
      expect(client.updateExecutionTarget).toHaveBeenCalledWith("docker", {
        workspaceRoot: "/workspace",
        docker: { image: null, cpus: 2, memoryMb: 4096, diskGb: 50 },
      });
    });
  });

  it("deletes a custom target", async () => {
    const client = setupClient(makeTargets());
    renderWithClient(<ExecutionTargetsSettings />, client);

    fireEvent.click(await screen.findByTestId("delete-target-wsl-ubuntu"));
    await waitFor(() => {
      expect(client.deleteExecutionTarget).toHaveBeenCalledWith("wsl-ubuntu");
    });
  });

  it("shows error when loading execution targets fails", async () => {
    const client = setupClient([]);
    client.executionTargets = vi.fn(async () => {
      throw new Error("Targets API offline");
    });
    renderWithClient(<ExecutionTargetsSettings />, client);

    const err = await screen.findByTestId("execution-targets-error");
    expect(err.textContent).toContain("Targets API offline");
  });

  it("discovers WSL distros and scans + confirms SSH host key fingerprint", async () => {
    const client = setupClient(makeTargets());
    client.discoverWslDistros = vi.fn(async () => ({
      supported: true,
      distros: [
        { name: "Ubuntu-24.04", state: "Running", version: 2, isDefault: true },
        { name: "Debian", state: "Stopped", version: 2, isDefault: false },
      ],
      reason: null,
    }));
    client.scanSshFingerprint = vi.fn(async () => ({
      ok: true,
      fingerprint: "SHA256:scanned-key-123",
      keyType: "ssh-ed25519",
      error: null,
    }));

    renderWithClient(<ExecutionTargetsSettings />, client);

    fireEvent.click(await screen.findByTestId("add-execution-target-btn"));
    fireEvent.click(screen.getByTestId("discover-wsl-btn"));

    const debianChip = await screen.findByTestId("wsl-distro-chip-Debian");
    fireEvent.click(debianChip);
    expect((screen.getByLabelText("Distro") as HTMLInputElement).value).toBe("Debian");

    fireEvent.click(screen.getByRole("button", { name: "SSH" }));
    fireEvent.change(screen.getByLabelText("Host"), { target: { value: "build.internal" } });
    fireEvent.click(screen.getByTestId("scan-ssh-fingerprint-btn"));

    const pendingBox = await screen.findByTestId("pending-ssh-fingerprint");
    expect(pendingBox.textContent).toContain("SHA256:scanned-key-123");
    // Not auto-filled until explicit confirmation
    expect((screen.getByLabelText("Known host fingerprint") as HTMLInputElement).value).toBe("");

    fireEvent.click(screen.getByTestId("confirm-ssh-fingerprint-btn"));
    expect((screen.getByLabelText("Known host fingerprint") as HTMLInputElement).value).toBe(
      "SHA256:scanned-key-123",
    );
  });
});
