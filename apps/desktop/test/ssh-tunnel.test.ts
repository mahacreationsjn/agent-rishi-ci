import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ServerConnectionRegistryStore } from "../src/main/server-registry";
import { buildSshTunnelArgs } from "../src/main/ssh-tunnel";

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString("utf8"),
  },
}));

describe("SSH Tunnel Manager (Track A)", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("builds hardened ssh -N -L tunnel arguments and quotes known_hosts with spaces", () => {
    const args = buildSshTunnelArgs(
      {
        host: "runner.internal",
        port: 2222,
        username: "rishi",
        identityFile: "/home/rishi/.ssh/id_ed25519",
        remotePort: 4317,
        knownHostFingerprint: "SHA256:abc",
      },
      51234,
      "C:\\Users\\John Doe\\.agent-rishi\\known_hosts",
    );

    expect(args).toContain("-N");
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("127.0.0.1:51234:127.0.0.1:4317");
    expect(args).toContain('UserKnownHostsFile="C:\\Users\\John Doe\\.agent-rishi\\known_hosts"');
    expect(args).toContain("rishi@runner.internal");
  });

  it("rejects adversarial SSH host and username injection payloads", () => {
    expect(() =>
      buildSshTunnelArgs(
        {
          host: "evil.com; rm -rf /",
          port: 22,
          username: "rishi",
          identityFile: null,
          remotePort: 4317,
          knownHostFingerprint: null,
        },
        50000,
      ),
    ).toThrow(/Invalid SSH host/);

    expect(() =>
      buildSshTunnelArgs(
        {
          host: "runner.internal",
          port: 22,
          username: "rishi\nwhoami",
          identityFile: null,
          remotePort: 4317,
          knownHostFingerprint: null,
        },
        50000,
      ),
    ).toThrow(/Invalid SSH username/);
  });

  it("immediately marks disconnected SSH connection unreachable in registry", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "rishi-tunnel-reg-"));
    dirs.push(homeDir);
    const store = new ServerConnectionRegistryStore({ homeDir });

    const sshConn = store.add({
      name: "SSH Box",
      kind: "ssh",
      ssh: {
        host: "box.internal",
        port: 22,
        username: "dev",
        identityFile: null,
        remotePort: 4317,
        knownHostFingerprint: null,
      },
      terminalShell: "auto",
    });

    store.markDisconnected(sshConn.id, "SSH tunnel closed (exit 255)");
    const updated = store.get(sshConn.id);
    expect(updated?.status).toBe("unreachable");
    expect(updated?.lastError).toBe("SSH tunnel closed (exit 255)");
  });
});
