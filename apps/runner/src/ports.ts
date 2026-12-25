import { execFile } from "node:child_process";
import { connect } from "node:net";
import type { RunnerCommandResult } from "@agent-rishi/contracts";
import { windowsTool } from "@agent-rishi/providers";
import { type ProcessRow, runsInside, withDescendants } from "./process/inside";
import { processTable } from "./process/table";
import { listDescendants } from "./process/tree";

type PortList = RunnerCommandResult<"ports.list">["ports"];

export interface ListeningSocket {
  port: number;
  pid: number;
  /** Bound address, e.g. `127.0.0.1`, `0.0.0.0`, `::`. */
  address: string;
}

const LOCAL = new Set(["127.0.0.1", "0.0.0.0", "::", "::1", "*", "[::]", "[::1]"]);

/**
 * Parse `netstat -ano` (Windows) listening rows. Matched by the unconnected remote address
 * rather than the state word, which Windows localizes.
 */
export function parseNetstat(output: string): ListeningSocket[] {
  const out: ListeningSocket[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0:0|\[::\]:0)\s+\S+\s+(\d+)\s*$/i.exec(line);
    if (!m) continue;
    out.push({ address: m[1] as string, port: Number(m[2]), pid: Number(m[3]) });
  }
  return out;
}

/** Parse `lsof -nP -iTCP -sTCP:LISTEN -F pn` field output. */
export function parseLsof(output: string): ListeningSocket[] {
  const out: ListeningSocket[] = [];
  let pid = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n")) {
      const m = /^n(.*):(\d+)$/.exec(line);
      if (m) out.push({ address: m[1] as string, port: Number(m[2]), pid });
    }
  }
  return out;
}

function exec(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    // netstat can take several seconds on a busy Windows machine.
    execFile(file, args, { windowsHide: true, timeout: 30_000 }, (error, stdout) =>
      resolve(error && !stdout ? "" : stdout),
    );
  });
}

/** Listening TCP sockets on this machine reachable from localhost. */
export async function listeningSockets(): Promise<ListeningSocket[]> {
  const all =
    process.platform === "win32"
      ? parseNetstat(await exec(windowsTool("netstat.exe"), ["-ano"]))
      : parseLsof(await exec("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pn"]));
  return all.filter((s) => LOCAL.has(s.address));
}

/**
 * True when something accepts TCP connections on 127.0.0.1:port. A closed port is refused at
 * once, so the timeout only bounds filtered ports; keep it generous for a busy event loop.
 */
export function probePort(port: number, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * The processes that run in `cwd`, and everything they started. Windows doesn't tell a process's
 * working folder: there, one counts by its program and command line.
 */
export function runningIn(
  cwd: string,
  rows: readonly ProcessRow[],
  windows = process.platform === "win32",
): Set<number> {
  const inside = rows.filter((row) => runsInside(cwd, row, windows)).map((row) => row.pid);
  return withDescendants(inside, rows);
}

/**
 * Dev-server discovery (§12.2): listening localhost ports owned by processes this runner
 * started (terminals, setup scripts, agents and their children), plus any `probe` ports
 * (e.g. the `devServer.port` from `.agent-rishi/project.json`) that accept connections. With
 * `cwd`, only what runs in that folder: one session's servers.
 */
export async function listPorts(probe: number[] = [], cwd?: string): Promise<PortList> {
  const [sockets, ours] = await Promise.all([
    listeningSockets(),
    cwd === undefined
      ? listDescendants(process.pid).then(
          (pids) => new Set(pids),
          () => new Set<number>(),
        )
      : processTable().then(
          (rows) => runningIn(cwd, rows),
          () => new Set<number>(),
        ),
  ]);
  const byPort = new Map<number, number | null>();
  for (const s of sockets) if (ours.has(s.pid) && !byPort.has(s.port)) byPort.set(s.port, s.pid);
  for (const port of probe) {
    if (byPort.has(port)) continue;
    if (await probePort(port)) {
      byPort.set(port, sockets.find((s) => s.port === port)?.pid ?? null);
    }
  }
  return [...byPort.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([port, pid]) => ({ port, pid, url: `http://localhost:${port}` }));
}
