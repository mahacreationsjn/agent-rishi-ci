import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerLock } from "@agent-rishi/contracts";
import { askServer, type ServerAnswer } from "@agent-rishi/providers/lock-proof";

/** Files the desktop app reads in the Agent Rishi home (same layout as the server's `homePaths`). */
export function homeFiles(home: string) {
  return {
    token: join(home, "install-token"),
    serverLock: join(home, "server.json"),
    runnerLock: join(home, "runner", "runner.json"),
    logs: join(home, "logs"),
    /** The app's Chromium profile, window state and logs live here, next to the data. */
    desktop: join(home, "desktop"),
  };
}

/** Either attach to a live server for this home (started by `agent-rishi`), or start our own. */
export type ServerPlan =
  | { kind: "attach"; lock: ServerLock; token: string }
  | { kind: "start" }
  /** The lock's process is there, but what is on its port can't be used (`why`, for the user). */
  | { kind: "blocked"; why: string };

export interface PlanDeps {
  readLock(file: string): unknown;
  isAlive(pid: number): boolean;
  /** The home's install token, null when it has none. */
  token(home: string): string | null;
  /** Who answers on that port: the server with this token, or something else (`askServer`). */
  answer(port: number, token: string): Promise<ServerAnswer>;
}

/**
 * Decide how to get a server (§17): the same home as `agent-rishi` means the same data, so a
 * server already running for it (lock file, live pid, and it proves that it has the home's install
 * token) is reused; otherwise the app starts one. A stale or unreadable lock means start. The pid
 * alone shows nothing: after a crash another program, another user's too, may have it, and the port.
 */
export async function planServer(home: string, deps: PlanDeps = defaultDeps): Promise<ServerPlan> {
  const lock = liveLock(home, deps);
  const token = lock && deps.token(home);
  if (!lock || !token) return { kind: "start" };
  const answer = await deps.answer(lock.port, token);
  if (answer === "proved") return { kind: "attach", lock, token };
  if (answer === "gone") return { kind: "start" };
  const { serverLock } = homeFiles(home);
  return {
    kind: "blocked",
    why:
      answer === "silent"
        ? `Agent Rishi's server (process ${lock.pid}) is running but doesn't answer. Try again in a moment, or stop it with \`agent-rishi stop\`. If no Agent Rishi is running, delete ${serverLock}.`
        : `Something on port ${lock.port} answers but can't prove that it is this computer's Agent Rishi server, so nothing was sent to it. After an update that is the old version, still running: stop it with \`agent-rishi stop\`. If no Agent Rishi is running, delete ${serverLock}.`,
  };
}

/**
 * Whether Help > Retry may connect again for an attached server that stopped answering: when
 * that server is gone, or the home's server answers (perhaps on another port). A server that
 * still runs but doesn't answer (busy or stuck) is kept, so a retry never starts a second
 * server on the same data beside it.
 */
export async function mayReconnect(home: string, deps: PlanDeps = defaultDeps): Promise<boolean> {
  const lock = liveLock(home, deps);
  const token = lock && deps.token(home);
  return !lock || !token || (await deps.answer(lock.port, token)) !== "silent";
}

/** The home's server lock, when it parses and names a live process. */
function liveLock(home: string, deps: PlanDeps): ServerLock | null {
  const parsed = ServerLock.safeParse(deps.readLock(homeFiles(home).serverLock));
  return parsed.success && deps.isAlive(parsed.data.pid) ? parsed.data : null;
}

/** The install token, or null when the home has none yet (the server creates it). */
export function readToken(home: string): string | null {
  try {
    const token = readFileSync(homeFiles(home).token, "utf8").trim();
    return token.length >= 32 ? token : null;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const defaultDeps: PlanDeps = {
  readLock(file) {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  },
  isAlive: isProcessAlive,
  token: readToken,
  answer: (port, token) => askServer(`http://127.0.0.1:${port}`, token),
};

/** Whether the server with this token answers at `url`, on this computer. */
export async function serverHealthy(url: string, token: string): Promise<boolean> {
  return (await askServer(url, token)) === "proved";
}
