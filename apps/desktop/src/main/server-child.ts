import { type ChildProcess, fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { createWriteStream } from "node:fs";
import { createRequire } from "node:module";

/** What `ServerProcess` uses of a child process. */
export type ServerChild = Pick<ChildProcess, "pid" | "connected" | "kill"> & {
  send(message: object, sent: (error: Error | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "message", listener: (message: unknown) => void): unknown;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
};

export interface ServerLaunch {
  entry: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  logFile: string;
  /** `logFile`, open for appending; the caller closes it. */
  log: number;
}

/** The app's binary as Node.js (`ELECTRON_RUN_AS_NODE`, which `fork` sets). */
export function forkServer({ entry, args, env, log }: ServerLaunch): ServerChild {
  return fork(entry, args, { stdio: ["ignore", log, log, "ipc"], env, windowsHide: true });
}

/** One of Electron's utility processes: runs the app's own `entry` only, with the fuse off. */
export function utilityServer({ entry, args, env, logFile }: ServerLaunch): ServerChild {
  // Not a static import: tests load this module without Electron.
  const { utilityProcess } = createRequire(import.meta.url)(
    "electron",
  ) as typeof import("electron");
  const child = utilityProcess.fork(entry, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env,
    serviceName: "Agent Rishi server",
  });
  const out = createWriteStream(logFile, { flags: "a" });
  out.on("error", () => undefined);
  for (const stream of [child.stdout, child.stderr]) stream?.pipe(out, { end: false });
  return new UtilityChild(child, () => out.end());
}

class UtilityChild extends EventEmitter {
  connected = true;
  /** `child.pid` is gone by the time a caller may want to kill or name it. */
  pid: number | undefined;

  constructor(
    private readonly child: Electron.UtilityProcess,
    closed: () => void,
  ) {
    super();
    this.pid = child.pid;
    child.once("spawn", () => {
      this.pid = child.pid;
    });
    child.on("message", (message) => this.emit("message", message));
    child.once("exit", (code) => {
      this.connected = false;
      closed();
      this.emit("close", code, null);
    });
  }

  send(message: object, sent: (error: Error | null) => void): void {
    try {
      this.child.postMessage(message);
      sent(null);
    } catch (error) {
      sent(error instanceof Error ? error : new Error(String(error)));
    }
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (signal !== "SIGKILL") return this.child.kill();
    try {
      return this.pid !== undefined && process.kill(this.pid, "SIGKILL");
    } catch {
      return false; // Already gone.
    }
  }
}
