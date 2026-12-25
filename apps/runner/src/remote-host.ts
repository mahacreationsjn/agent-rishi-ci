import { chmodSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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

/** The folders in `dir` whose name `matches`; none when it can't be read. */
function foldersIn(dir: string, matches: (name: string) => boolean): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && matches(e.name))
      .map((e) => join(dir, e.name));
  } catch {
    return [];
  }
}

const isRunnerHome = (name: string) => name.startsWith(".runner-");

/**
 * What a sandbox on this machine hides: the other projects' folders in this runner's workspace
 * root and in `roots` (those the server's projects and targets use, which may be on this machine
 * too), and the other runners' homes, with their tokens, next to this one's. Each root also names a
 * folder that isn't there, so the sandbox shows the root as it is now and no project added later.
 */
function othersHere(home: string, roots: readonly string[]): string[] {
  const own = dirname(home);
  const shared = isRunnerHome(basename(home)) && PROJECT_FOLDER.test(basename(own));
  const all = new Set([
    ...(shared ? [dirname(own)] : []),
    ...roots.map((root) => resolve(root.replace(/^~(?=\/|$)/, homedir()))),
  ]);
  return [
    ...(shared ? foldersIn(own, (name) => isRunnerHome(name) && name !== basename(home)) : []),
    ...[...all].flatMap((root) => [
      ...foldersIn(root, (name) => PROJECT_FOLDER.test(name) && join(root, name) !== own),
      ...(existsSync(root) ? [join(root, "added-later--00000000")] : []),
    ]),
  ];
}

/** Make a folder only this user may open: a machine others use may let them read a new one. */
export function privateFolder(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Not this user's own (a mounted volume): whoever made it decided who may open it.
  }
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
      privateFolder(dirname(artifactsDir));
      privateFolder(artifactsDir);
      return {
        ...command,
        options: {
          ...options,
          agentRishiHome: home,
          artifactsDir,
          ...(sandbox ? { sandbox: { hide: othersHere(home, sandbox.hide) } } : {}),
        },
      };
    }
    case "workspace.prepare":
      // Files attached to the first message arrive before the session starts.
      privateFolder(dirname(artifactsOf(home, command.sessionId)));
      privateFolder(artifactsOf(home, command.sessionId));
      return command.sandbox
        ? { ...command, sandbox: { hide: othersHere(home, command.sandbox.hide) } }
        : command;
    case "check.run":
      return command.sandbox
        ? { ...command, sandbox: { hide: othersHere(home, command.sandbox.hide) } }
        : command;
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
    orphans: true,
    ...ctx.processes,
  });
  await deleteTree(path);
  await deleteTree(artifactsOf(ctx.home, cmd.sessionId));
  return {};
}
