import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { homedir } from "node:os";
import type { SshServerConnectionConfig } from "@agent-rishi/contracts";
import { findProgram } from "./find-program";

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
    // Says when its end of the tunnel is open (`READY`).
    "-v",
    "-N",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "GSSAPIDelegateCredentials=no",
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

/**
 * What `ssh -v` says once it signed in and its forwards are open: with `ExitOnForwardFailure` it
 * ends before this when another program has the local port. Somebody answering on that port shows
 * nothing: the port is in ssh's arguments, which other users of the computer can read.
 */
const READY = /Entering interactive session/;
const READY_TIMEOUT_MS = 20_000;

export interface ActiveTunnel {
  connectionId: string;
  localPort: number;
  localUrl: string;
}

interface Tunnel extends ActiveTunnel {
  child: ChildProcess;
  stopping: boolean;
}

/**
 * The SSH port-forward tunnels (`ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>`) to saved
 * servers: the one the window uses, and while it switches, the next one's. Each `ssh` is known
 * until it ends. A tunnel that drops is told at once, so the UI never shows a stale connection as
 * active.
 */
export class SshTunnelManager {
  private readonly open = new Map<string, Tunnel>();
  private readonly starting = new Map<string, Promise<ActiveTunnel>>();
  /** Those whose `ssh` hasn't said yet that they are open. */
  private readonly unready = new Set<Tunnel>();

  constructor(
    private readonly onDisconnect: (connectionId: string, reason: string) => void = () => {},
  ) {}

  /** The open tunnel to a saved server. */
  current(connectionId: string): ActiveTunnel | null {
    const tunnel = this.open.get(connectionId);
    return tunnel ? pick(tunnel) : null;
  }

  /** Open the tunnel to a server, or wait for the one being opened; the others stay. */
  start(
    connectionId: string,
    cfg: SshServerConnectionConfig,
    knownHostsFile?: string,
  ): Promise<ActiveTunnel> {
    const ready = this.current(connectionId);
    if (ready) return Promise.resolve(ready);
    const pending =
      this.starting.get(connectionId) ??
      this.connect(connectionId, cfg, knownHostsFile).finally(() =>
        this.starting.delete(connectionId),
      );
    this.starting.set(connectionId, pending);
    return pending;
  }

  private async connect(
    connectionId: string,
    cfg: SshServerConnectionConfig,
    knownHostsFile?: string,
  ): Promise<ActiveTunnel> {
    const localPort = await allocateLocalPort();
    const args = buildSshTunnelArgs(cfg, localPort, knownHostsFile);
    const ssh = findProgram("ssh");
    if (!ssh) throw new Error("Couldn't start ssh: it isn't installed, or not on PATH");
    const child = spawn(ssh, args, {
      cwd: homedir(),
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const localUrl = `http://127.0.0.1:${localPort}`;
    const tunnel: Tunnel = { connectionId, localPort, localUrl, child, stopping: false };

    this.unready.add(tunnel);
    let said = "";
    return new Promise<ActiveTunnel>((resolve, reject) => {
      let settled = false;
      const fail = (reason: string) => {
        clearTimeout(timer);
        this.unready.delete(tunnel);
        if (this.open.get(connectionId) === tunnel) {
          this.open.delete(connectionId);
          if (!tunnel.stopping) this.onDisconnect(connectionId, reason);
        }
        if (settled) return;
        settled = true;
        kill(tunnel);
        reject(new Error(reason));
      };
      const timer = setTimeout(
        () => fail(lastWords(said) || "The SSH server didn't answer in time"),
        READY_TIMEOUT_MS,
      );
      child.stderr?.on("data", (chunk: Buffer) => {
        said = (said + chunk.toString("utf8")).slice(-16_384);
        if (settled || !READY.test(said)) return;
        settled = true;
        clearTimeout(timer);
        this.unready.delete(tunnel);
        this.open.set(connectionId, tunnel);
        resolve(pick(tunnel));
      });
      // No ssh to run: there is no "exit" then, and an "error" nobody listens for would end the app.
      child.once("error", (error) => fail(`Couldn't start ssh: ${error.message}`));
      child.once("close", (code, signal) =>
        fail(lastWords(said) || `SSH tunnel closed (${signal ?? `exit ${code ?? "unknown"}`})`),
      );
    });
  }

  /** Close a server's tunnel. */
  stop(connectionId: string): void {
    const tunnel = this.open.get(connectionId);
    this.open.delete(connectionId);
    if (tunnel) kill(tunnel);
  }

  /** Close every tunnel but the one to `connectionId`, those being opened too. */
  keepOnly(connectionId: string | null): void {
    for (const id of [...this.open.keys()]) if (id !== connectionId) this.stop(id);
    for (const tunnel of this.unready) if (tunnel.connectionId !== connectionId) kill(tunnel);
  }
}

const pick = ({ connectionId, localPort, localUrl }: ActiveTunnel): ActiveTunnel => ({
  connectionId,
  localPort,
  localUrl,
});

function kill(tunnel: Tunnel): void {
  tunnel.stopping = true;
  try {
    tunnel.child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
}

/** What ssh said for people: its own messages, without the ones `-v` adds. */
function lastWords(said: string): string {
  return said
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.trim() &&
        !/^(?:debug\d:|OpenSSH_|Authenticated to |Transferred: |Bytes per)/.test(line),
    )
    .join("\n")
    .trim()
    .slice(-2_048);
}
