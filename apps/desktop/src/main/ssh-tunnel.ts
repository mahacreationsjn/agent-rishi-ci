import { type ChildProcess, spawn } from "node:child_process";
import { createServer, connect as tcpConnect } from "node:net";
import type { SshServerConnectionConfig } from "@agent-rishi/contracts";

function assertSafeSshToken(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\s"'`$;|&<>\\\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid SSH ${field}`);
  }
  return trimmed;
}

export function buildSshTunnelArgs(
  cfg: SshServerConnectionConfig,
  localPort: number,
  knownHostsFile?: string,
): string[] {
  const host = assertSafeSshToken(cfg.host, "host");
  const username = assertSafeSshToken(cfg.username, "username");
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    throw new Error("Invalid SSH port");
  }
  if (!Number.isInteger(cfg.remotePort) || cfg.remotePort < 1 || cfg.remotePort > 65535) {
    throw new Error("Invalid SSH remotePort");
  }

  const args = [
    "-N",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-p",
    String(cfg.port),
    "-L",
    `127.0.0.1:${localPort}:127.0.0.1:${cfg.remotePort}`,
  ];

  if (knownHostsFile) {
    args.push("-o", `UserKnownHostsFile="${knownHostsFile}"`);
  }
  if (cfg.identityFile) {
    args.push("-i", cfg.identityFile);
  }
  args.push(`${username}@${host}`);
  return args;
}

async function allocateLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate local tunnel port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForPortReady(
  port: number,
  isExited: () => boolean,
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isExited()) return false;
    const ok = await new Promise<boolean>((resolve) => {
      const sock = tcpConnect({ host: "127.0.0.1", port });
      sock.setTimeout(500);
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        sock.destroy();
        resolve(false);
      });
      sock.once("timeout", () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

export interface ActiveTunnel {
  connectionId: string;
  localPort: number;
  localUrl: string;
}

/**
 * Manages the Desktop SSH port-forward tunnel (`ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>`)
 * for `ServerConnection.kind === "ssh"`. Immediately reports disconnects so the UI never shows
 * a stale connection as active.
 */
export class SshTunnelManager {
  private active: {
    connectionId: string;
    localPort: number;
    child: ChildProcess;
    stopping: boolean;
  } | null = null;

  constructor(
    private readonly onDisconnect: (connectionId: string, reason: string) => void = () => {},
  ) {}

  current(): ActiveTunnel | null {
    if (!this.active) return null;
    return {
      connectionId: this.active.connectionId,
      localPort: this.active.localPort,
      localUrl: `http://127.0.0.1:${this.active.localPort}`,
    };
  }

  async start(
    connectionId: string,
    cfg: SshServerConnectionConfig,
    knownHostsFile?: string,
  ): Promise<ActiveTunnel> {
    if (this.active?.connectionId === connectionId) {
      return {
        connectionId,
        localPort: this.active.localPort,
        localUrl: `http://127.0.0.1:${this.active.localPort}`,
      };
    }

    this.stop();
    const localPort = await allocateLocalPort();
    const args = buildSshTunnelArgs(cfg, localPort, knownHostsFile);

    let exited = false;
    let stderr = "";
    const child = spawn("ssh", args, {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2048);
    });

    const entry = { connectionId, localPort, child, stopping: false };
    this.active = entry;

    const ended = (reason: string) => {
      exited = true;
      if (this.active !== entry) return;
      this.active = null;
      if (!entry.stopping) this.onDisconnect(connectionId, reason);
    };
    // No ssh to run (not installed, not on PATH): there is no "exit" then, and an "error"
    // nobody listens for would end the app.
    child.once("error", (error) => {
      stderr = `Couldn't start ssh: ${error.message}`;
      ended(stderr);
    });
    child.once("exit", (code, signal) =>
      ended(stderr.trim() || `SSH tunnel closed (${signal ?? `exit ${code ?? "unknown"}`})`),
    );

    const ready = await waitForPortReady(localPort, () => exited);
    if (!ready) {
      // Only its own: a newer connection may have replaced it while it waited.
      if (this.active === entry) this.stop();
      throw new Error(stderr.trim() || "SSH tunnel failed to bind local forwarding port");
    }

    return {
      connectionId,
      localPort,
      localUrl: `http://127.0.0.1:${localPort}`,
    };
  }

  stop(): void {
    if (!this.active) return;
    const entry = this.active;
    entry.stopping = true;
    this.active = null;
    try {
      entry.child.kill("SIGTERM");
    } catch {
      // already exited
    }
  }
}
