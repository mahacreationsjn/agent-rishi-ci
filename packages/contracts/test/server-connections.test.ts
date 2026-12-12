import { describe, expect, it } from "vitest";
import { ServerConnection, ServerConnectionRegistry, TerminalShellPreference } from "../src";

const NOW = "2026-12-12T08:00:00.000Z";

describe("ServerConnection contracts", () => {
  it("parses local and http server connections with defaults", () => {
    const local = ServerConnection.parse({
      id: "srv-local",
      name: "QR-DEV",
      kind: "local",
      url: "http://127.0.0.1:28894",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(local.status).toBe("unknown");
    expect(local.terminalShell).toBe("auto");
    expect(local.hasCredential).toBe(false);
    expect(local.keychainRef).toBeNull();

    const remote = ServerConnection.parse({
      id: "srv-remote",
      name: "Prod Server",
      kind: "http",
      url: "https://rishi.example.com",
      keychainRef: "agent-rishi:server:srv-remote",
      hasCredential: true,
      terminalShell: "zsh",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(remote.kind).toBe("http");
    expect(remote.terminalShell).toBe("zsh");
  });

  it("parses ssh and wsl server connections", () => {
    const ssh = ServerConnection.parse({
      id: "srv-ssh",
      name: "Build Box",
      kind: "ssh",
      ssh: {
        host: "build.internal",
        username: "qr-dev",
      },
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(ssh.ssh?.port).toBe(22);
    expect(ssh.ssh?.remotePort).toBe(4317);

    const wsl = ServerConnection.parse({
      id: "srv-wsl",
      name: "WSL Ubuntu",
      kind: "wsl",
      wsl: {
        distro: "Ubuntu-24.04",
      },
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(wsl.wsl?.remotePort).toBe(4317);
    expect(wsl.wsl?.username).toBeNull();
  });

  it("rejects mismatched kind and transport configuration", () => {
    expect(
      ServerConnection.safeParse({
        id: "bad-http",
        name: "No URL",
        kind: "http",
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);

    expect(
      ServerConnection.safeParse({
        id: "bad-ssh",
        name: "No SSH",
        kind: "ssh",
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);

    expect(
      ServerConnection.safeParse({
        id: "bad-wsl",
        name: "No WSL",
        kind: "wsl",
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);
  });

  it("validates TerminalShellPreference and ServerConnectionRegistry defaults", () => {
    for (const shell of ["auto", "bash", "zsh", "sh", "pwsh", "cmd"]) {
      expect(TerminalShellPreference.parse(shell)).toBe(shell);
    }
    expect(TerminalShellPreference.safeParse("fish-invalid").success).toBe(false);

    const reg = ServerConnectionRegistry.parse({});
    expect(reg).toEqual({
      version: 1,
      activeConnectionId: null,
      connections: [],
    });
  });
});
