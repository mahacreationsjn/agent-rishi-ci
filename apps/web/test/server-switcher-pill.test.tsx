import type { AgentRishiDesktopServersApi, ServerConnectionRegistry } from "@agent-rishi/contracts";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ServerSwitcherPill } from "@/components/shell/server-switcher-pill";
import { renderWithClient } from "./utils";

const NOW = "2026-12-13T00:00:00.000Z";

function makeApi() {
  let changeListener: ((reg: ServerConnectionRegistry) => void) | undefined;
  const registry: ServerConnectionRegistry = {
    version: 1,
    activeConnectionId: "local",
    connections: [
      {
        id: "local",
        name: "Local Server",
        kind: "local",
        isDefault: true,
        url: "http://127.0.0.1:4317",
        ssh: null,
        wsl: null,
        keychainRef: null,
        hasCredential: false,
        terminalShell: "auto",
        status: "connected",
        lastCheckedAt: NOW,
        lastError: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: "ssh-1",
        name: "Dev SSH",
        kind: "ssh",
        isDefault: false,
        url: null,
        ssh: {
          host: "dev.internal",
          port: 22,
          username: "ubuntu",
          identityFile: null,
          remotePort: 4317,
          knownHostFingerprint: "SHA256:fp",
        },
        wsl: null,
        keychainRef: null,
        hasCredential: false,
        terminalShell: "auto",
        status: "unknown",
        lastCheckedAt: null,
        lastError: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
  };

  const api: AgentRishiDesktopServersApi = {
    list: vi.fn(async () => registry),
    add: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    test: vi.fn(async () => ({ ok: true, status: "connected" as const, error: null })),
    switchTo: vi.fn(async (id) => ({ ok: true, activeConnectionId: id, error: null })),
    onChange: vi.fn((fn) => {
      changeListener = fn;
      return () => {
        changeListener = undefined;
      };
    }),
  };

  return { api, registry, emitChange: (next: ServerConnectionRegistry) => changeListener?.(next) };
}

describe("ServerSwitcherPill", () => {
  it("renders nothing when serversApi is null", () => {
    const { container } = renderWithClient(<ServerSwitcherPill serversApi={null} />, undefined, {
      withRouter: true,
    });
    expect(container.textContent).toBe("");
  });

  it("renders active server pill and updates status immediately when tunnel disconnects", async () => {
    const { api, registry, emitChange } = makeApi();
    renderWithClient(<ServerSwitcherPill serversApi={api} />, undefined, { withRouter: true });

    const pill = await screen.findByTestId("active-server-pill");
    expect(pill.textContent).toContain("Local Server");
    expect(screen.getByTestId("active-server-status-dot").className).toContain("bg-status-done");

    // Simulate SSH tunnel disconnect pushed from main process
    act(() => {
      emitChange({
        ...registry,
        activeConnectionId: "ssh-1",
        connections: registry.connections.map((c) =>
          c.id === "ssh-1" ? { ...c, status: "unreachable", lastError: "Tunnel closed" } : c,
        ),
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("active-server-pill").textContent).toContain("Dev SSH");
      expect(screen.getByTestId("active-server-status-dot").className).toContain("bg-destructive");
    });
  });

  it("opens dropdown and switches server on click", async () => {
    const { api } = makeApi();
    renderWithClient(<ServerSwitcherPill serversApi={api} />, undefined, { withRouter: true });

    const pill = await screen.findByTestId("active-server-pill");
    fireEvent.pointerDown(pill, { button: 0, pointerType: "mouse" });
    fireEvent.click(pill);

    const sshOption = await screen.findByTestId("quick-switch-ssh-1");
    fireEvent.click(sshOption);

    await waitFor(() => {
      expect(api.switchTo).toHaveBeenCalledWith("ssh-1");
    });
  });
});
