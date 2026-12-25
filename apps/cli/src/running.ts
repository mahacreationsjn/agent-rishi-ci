import { readFileSync } from "node:fs";
import { ServerLock } from "@agent-rishi/contracts";
import { askServer } from "@agent-rishi/providers";
import { processTable } from "@agent-rishi/runner";
import { type HomePaths, isProcessAlive } from "@agent-rishi/server";

/**
 * The home's server, as its `server.json` and its port tell:
 * - `running`: it answers and proved that it has this home's install token (`token` null: the
 *   token was taken away, so there is nothing it could prove, or be told);
 * - `unclear`: its process is there, but what is on its port doesn't answer (it is busy), or can't
 *   prove anything (another program, or a server of an older version);
 * - `none`.
 */
export type HomeServer =
  | { kind: "none" }
  | { kind: "running"; lock: ServerLock; token: string | null }
  | { kind: "unclear"; lock: ServerLock; why: "busy" | "unproven" };

/** A server writes its lock at most this long after its process started. */
const START_SLACK_MS = 2 * 60_000;

function readLock(file: string): ServerLock | undefined {
  try {
    return ServerLock.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

function readToken(file: string): string | null {
  try {
    return readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** Whether the lock's pid is still the process that wrote it, by when it started; null: unknown. */
export async function wroteLock(
  lock: ServerLock,
  table: typeof processTable = processTable,
): Promise<boolean | null> {
  const rows = await table().catch(() => []);
  const started = rows.find((r) => r.pid === lock.pid)?.startedAt;
  if (!started) return null;
  const written = Date.parse(lock.startedAt);
  return started <= written + 5_000 && started >= written - START_SLACK_MS;
}

export async function homeServer(
  paths: Pick<HomePaths, "serverLock" | "token">,
  timeoutMs = 5_000,
): Promise<HomeServer> {
  const lock = readLock(paths.serverLock);
  if (!lock || !isProcessAlive(lock.pid)) return { kind: "none" };
  const token = readToken(paths.token);
  const answer = await askServer(`http://127.0.0.1:${lock.port}`, token ?? "none", { timeoutMs });
  if (answer === "proved") return { kind: "running", lock, token };
  if (answer === "gone") return { kind: "none" };
  // A pid in use again after a crash, and somebody else on the port.
  if ((await wroteLock(lock)) === false) return { kind: "none" };
  if (token === null && answer === "unproven") return { kind: "running", lock, token };
  return { kind: "unclear", lock, why: answer === "silent" ? "busy" : "unproven" };
}

/** What to tell the user about a server that couldn't be asked. Nothing was sent to it. */
export function unclearServer(
  server: Extract<HomeServer, { kind: "unclear" }>,
  home: string,
): string {
  const { pid, port } = server.lock;
  return server.why === "busy"
    ? `Agent Rishi's server (pid ${pid}) is running but doesn't answer on port ${port}. Nothing was changed. Try again in a moment, or stop it: agent-rishi stop`
    : `What answers on port ${port} can't prove that it is this home's Agent Rishi server (pid ${pid}), so nothing was sent to it. After an update that is the old version, still running: stop it with \`agent-rishi stop\`, then start it again. (Home: ${home})`;
}
