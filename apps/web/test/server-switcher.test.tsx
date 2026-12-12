import type {
  AgentRishiDesktopServersApi,
  ServerConnection,
  ServerConnectionRegistry,
} from "@agent-rishi/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ServerSwitcher } from "@/components/settings/server-switcher";
import { renderWithClient } from "./utils";

const NOW = "2026-12-12T00:00:00.000Z";

function makeServersApi(initial?: ServerConnectionRegistry): AgentRishiDesktopServersApi {
  let registry: ServerConnectionRegistry = initial ?? {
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
        id: "remote-1",
        name: "Staging Box",
        kind: "http",
        isDefault: false,
        url: "https://staging.internal:4317",
        ssh: null,
        wsl: null,
        keychainRef: "server:remote-1",
        hasCredential: true,
        terminalShell: "auto",
        status: "unknown",
        lastCheckedAt: null,
        lastError: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
  };

  return {
    list: vi.fn(async () => registry),
    add: vi.fn(async (input) => {
      const created: ServerConnection = {
        id: "remote-2",
        name: input.name,
        kind: input.kind,
        isDefault: false,
        url: input.url ?? null,
        ssh: input.ssh ?? null,
        wsl: input.wsl ?? null,
        keychainRef: input.credential ? "server:remote-2" : null,
        hasCredential: Boolean(input.credential),
        terminalShell: input.terminalShell ?? "auto",
        status: "unknown",
        lastCheckedAt: null,
        lastError: null,
        createdAt: NOW,
        updatedAt: NOW,
      };
      registry = { ...registry, connections: [...registry.connections, created] };
      return created;
    }),
    update: vi.fn(),
    remove: vi.fn(async (id) => {
      registry = {
        ...registry,
        connections: registry.connections.filter((c) => c.id !== id),
      };
      return { ok: true };
    }),
    test: vi.fn(async () => ({ ok: true, status: "connected" as const, error: null })),
    switchTo: vi.fn(async (id) => {
      registry = { ...registry, activeConnectionId: id };
      return { ok: true, activeConnectionId: id, error: null };
    }),
    onChange: vi.fn(() => () => {}),
  };
}

describe("ServerSwitcher", () => {
  it("renders nothing when serversApi is null (browser mode)", () => {
    const { container } = renderWithClient(<ServerSwitcher serversApi={null} />);
    expect(container.textContent).toBe("");
  });

  it("lists connections, tests health, switches active server, and deletes non-default connection", async () => {
    const api = makeServersApi();
    renderWithClient(<ServerSwitcher serversApi={api} />);

    expect(await screen.findByTestId("active-server-badge-local")).toBeTruthy();
    expect(screen.queryByTestId("delete-server-local")).toBeNull();
    expect(screen.getByTestId("delete-server-remote-1")).toBeTruthy();

    fireEvent.click(screen.getByTestId("test-server-remote-1"));
    await waitFor(() => {
      expect(api.test).toHaveBeenCalledWith("remote-1");
    });

    fireEvent.click(screen.getByTestId("switch-server-remote-1"));
    await waitFor(() => {
      expect(api.switchTo).toHaveBeenCalledWith("remote-1");
    });

    fireEvent.click(screen.getByTestId("delete-server-remote-1"));
    await waitFor(() => {
      expect(api.remove).toHaveBeenCalledWith("remote-1");
    });
  });

  it("adds a new remote HTTP server with keychain credential", async () => {
    const api = makeServersApi();
    renderWithClient(<ServerSwitcher serversApi={api} />);

    fireEvent.click(await screen.findByTestId("add-server-connection-btn"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Prod Server" } });
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://prod.internal:4317" },
    });
    fireEvent.change(screen.getByLabelText("Access token / credential (optional)"), {
      target: { value: "prod-token" },
    });
    fireEvent.submit(screen.getByTestId("add-server-connection-form"));

    await waitFor(() => {
      expect(api.add).toHaveBeenCalledWith({
        name: "Prod Server",
        kind: "http",
        url: "https://prod.internal:4317",
        terminalShell: "auto",
        credential: "prod-token",
      });
    });
  });
});
