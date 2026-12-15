import { mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
  RunnerBackendId,
  RunnerCommand,
  RunnerCommandOf,
  RunnerCommandResult,
} from "@agent-rishi/contracts";
import { CommandError } from "./errors";
import { endProcessesInside } from "./process/worktree-processes";
import { clonePath } from "./workspace/clone";
import { deleteTree } from "./workspace/delete-tree";
import type { RemoveContext } from "./workspace/leftover-processes";
import { sessionShort } from "./workspace/worktree";

/**
 * What differs on a runner with a disk of its own (any backend but `local`,
 * `docs/remote-runners.md` §8): the server's paths mean nothing here, so the folders an agent
 * is guarded from, or given, are this machine's.
 */

/** Where the files attached to a session's messages are kept on this runner (§10). */
function artifactsOf(home: string, sessionId: string): string {
  if (!/^[\w-]+$/.test(sessionId)) {
    throw new CommandError("invalid_session", "The session id can't name a folder");
  }
  return join(home, "artifacts", sessionId);
}

/** A project's folder in a target's workspace root: `<slug>--<project id's first 8>`. */
const PROJECT_FOLDER = /--[a-z0-9-]{8}$/i;

/** The other projects' folders next to this runner's, in a shared workspace root. */
function siblings(home: string): string[] {
  const own = dirname(home);
  if (!basename(home).startsWith(".runner-") || !PROJECT_FOLDER.test(basename(own))) return [];
  const root = dirname(own);
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== basename(own) && PROJECT_FOLDER.test(e.name))
    .map((e) => join(root, e.name));
}

/** `command` with the server's own folders replaced by this machine's. */
export function onThisHost(
  command: RunnerCommand,
  ctx: { home: string; backend: RunnerBackendId },
): RunnerCommand {
  const { home } = ctx;
  if (ctx.backend === "local") return command;
  switch (command.name) {
    case "session.start": {
      const { sandbox, ...options } = command.options;
      const artifactsDir = artifactsOf(home, command.sessionId);
      mkdirSync(artifactsDir, { recursive: true });
      return {
        ...command,
        options: {
          ...options,
          agentRishiHome: home,
          artifactsDir,
          ...(sandbox ? { sandbox: { hide: siblings(home) } } : {}),
        },
      };
    }
    case "workspace.prepare":
      // Files attached to the first message arrive before the session starts.
      mkdirSync(artifactsOf(home, command.sessionId), { recursive: true });
      return command.sandbox ? { ...command, sandbox: { hide: siblings(home) } } : command;
    case "check.run":
      return command.sandbox ? { ...command, sandbox: { hide: siblings(home) } } : command;
    default:
      return command;
  }
}

/**
 * `workspace.removeClone`: delete a session's clone and the files attached to its messages,
 * after ending its terminals and what its agent left running there. The folders come from the
 * session's id, never from the server, so nothing else can be named.
 */
export async function removeClone(
  cmd: RunnerCommandOf<"workspace.removeClone">,
  ctx: RemoveContext,
): Promise<RunnerCommandResult<"workspace.removeClone">> {
  const path = clonePath(ctx.home, sessionShort(cmd.sessionId));
  await ctx.terminals.closeUnder(path);
  await ctx.supervisor.killUnder(path);
  await endProcessesInside(path, {
    home: ctx.home,
    log: ctx.log,
    removing: true,
    ...ctx.processes,
  });
  await deleteTree(path);
  await deleteTree(artifactsOf(ctx.home, cmd.sessionId));
  return {};
}
