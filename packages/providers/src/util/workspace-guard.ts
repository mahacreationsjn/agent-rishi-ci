import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  AGENT_RISHI_CREDENTIAL_FILES,
  AGENT_RISHI_MCP_CONFIG_DIR,
  INVALID_COPY_SUFFIX,
  type WorkspaceFsErrorCode,
} from "@agent-rishi/contracts";
import { agentPermissionPath } from "../policy/agent-permissions";

/**
 * The guards of workspace file access (`docs/remote-runners.md` §10), shared by the server's
 * own disk and the runner's `fs.*`/`transfer.*`, so a path is refused the same way wherever the
 * workspace lives: paths outside the root (lexically, then through links), Agent Rishi's own
 * credential files and the `.invalid-*` copies kept of damaged ones (§15), writes to an agent's
 * own allow-list (§11.2) and writes inside `.git`.
 */

/** A refused or failed workspace file operation, with a `WorkspaceFsErrorCode`. */
export class WorkspaceFsError extends Error {
  constructor(
    readonly code: WorkspaceFsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceFsError";
  }
}

const caseInsensitive = (platform: string) => platform === "win32" || platform === "darwin";

/** The path functions of a platform (`process.platform` values). */
export function platformPath(platform: string = process.platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

/** True when `child` is `root` or inside it (no `..` escape, no other drive). */
export function isInsidePath(root: string, child: string, platform: string = process.platform) {
  const fold = (s: string) => (caseInsensitive(platform) ? s.toLowerCase() : s);
  return isWithin(platformPath(platform), fold(root), fold(child));
}

/** `isInsidePath` for two real paths of this machine (`realpathSync.native`), case included. */
export function isInsideRealPath(root: string, child: string): boolean {
  // `path.relative` ignores case on Windows, so a shared start is compared as text first.
  return child.startsWith(root) && isWithin(path, root, child);
}

function isWithin(p: path.PlatformPath, root: string, child: string): boolean {
  const rel = p.relative(root, child);
  return rel === "" || (!rel.startsWith(`..${p.sep}`) && rel !== ".." && !p.isAbsolute(rel));
}

/**
 * Where `requested` (relative to `root`, or absolute) points, checked by its text only, with
 * the path rules of the machine the workspace is on. The server runs this before it asks a
 * runner for anything, so a path that escapes never leaves the server.
 */
export function lexicalTarget(
  root: string,
  requested: string,
  platform: string = process.platform,
) {
  if (requested.includes("\0") || root.includes("\0")) {
    throw new WorkspaceFsError("path_outside_root", "Invalid path");
  }
  const p = platformPath(platform);
  const target = p.resolve(p.resolve(root), requested);
  if (!isInsidePath(p.resolve(root), target, platform)) {
    throw new WorkspaceFsError("path_outside_root", "Path is outside the workspace");
  }
  return target;
}

/** Real path of `p`, or of its nearest existing ancestor with the rest appended. */
function realish(p: string): string {
  let current = p;
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return p;
    rest.unshift(current.slice(parent.length).replace(/^[\\/]+/, ""));
    current = parent;
  }
  const real = realpathSync.native(current);
  return rest.length ? path.resolve(real, ...rest) : real;
}

/** Canonical form of a path on this machine, for comparing two paths. */
function canonical(p: string): string {
  const real = realish(path.resolve(p));
  return caseInsensitive(process.platform) ? real.toLowerCase() : real;
}

/**
 * True when `real` is Agent Rishi's runner state folder (`<home>/runner`: the lock file token and the
 * journal) or inside it.
 */
export function isRunnerState(real: string, home: string): boolean {
  return isInsidePath(canonical(path.join(home, "runner")), canonical(real));
}

/**
 * The real path of a workspace root on this machine. Refused: a root that isn't an absolute
 * folder (`root_invalid`), one that doesn't exist (`cwd_missing`), Agent Rishi's data folder itself,
 * and its runner state folder or a folder inside it. A root that contains the runner state
 * folder (a project in the folder Agent Rishi's data folder is in) is a workspace, but nothing in
 * that folder is listed, read or written (`assertWorkspaceReadable`).
 */
export function workspaceRoot(root: string, home: string): string {
  if (root.includes("\0") || !path.isAbsolute(root)) {
    throw new WorkspaceFsError("root_invalid", "The workspace root must be an absolute folder");
  }
  if (!existsSync(root)) {
    throw new WorkspaceFsError("cwd_missing", `${root} does not exist on this machine`);
  }
  const real = realpathSync.native(root);
  if (!statSync(real).isDirectory()) {
    throw new WorkspaceFsError("root_invalid", "The workspace root is not a folder");
  }
  if (canonical(real) === canonical(home) || isRunnerState(real, home)) {
    throw new WorkspaceFsError("root_invalid", "Agent Rishi's own folders are not a workspace");
  }
  return real;
}

/**
 * Resolve `requested` inside the workspace: by its text first, then through links (a link inside
 * the root must not point outside it). Returns the lexical and the real path.
 */
export function workspaceTarget(
  root: string,
  realRoot: string,
  requested: string,
): { target: string; real: string } {
  const target = lexicalTarget(root, requested);
  const real = realish(target);
  // Real paths carry the disk's own case, so `Proj` and `proj` are two folders where they differ.
  if (!isInsideRealPath(realRoot, real)) {
    throw new WorkspaceFsError("path_outside_root", "Path resolves outside the workspace");
  }
  return { target, real };
}

/** A real path relative to the real root, `/`-separated. */
export function workspaceRelative(realRoot: string, real: string): string {
  return path.relative(realRoot, real).split(path.sep).join("/");
}

/**
 * True when `file` is one of Agent Rishi's own credential files in `home` (§15), a copy Agent Rishi
 * kept of one it found damaged (`<file>.invalid-<timestamp>` next to it, with the same secrets),
 * or anything in the sessions' private MCP config folder (`AGENT_RISHI_MCP_CONFIG_DIR`).
 */
export function isAgentRishiCredentialFile(file: string, home: string): boolean {
  const target = canonical(file);
  if (isInsidePath(canonical(path.join(home, AGENT_RISHI_MCP_CONFIG_DIR)), target)) return true;
  const fold = (s: string) => (caseInsensitive(process.platform) ? s.toLowerCase() : s);
  return AGENT_RISHI_CREDENTIAL_FILES.some((name) => {
    const credential = path.join(home, name);
    if (canonical(credential) === target) return true;
    const copyPrefix = fold(`${path.basename(credential)}${INVALID_COPY_SUFFIX}`);
    return (
      path.dirname(target) === canonical(path.dirname(credential)) &&
      path.basename(target).startsWith(copyPrefix)
    );
  });
}

/**
 * Refuse reading Agent Rishi's own credential files (and their `.invalid-*` copies) and anything in
 * its runner state folder (the journal too), wherever the workspace root is.
 */
export function assertWorkspaceReadable(real: string, home: string): void {
  if (isAgentRishiCredentialFile(real, home)) {
    throw new WorkspaceFsError(
      "credential_file",
      `${path.basename(real)} is one of Agent Rishi's own credential files, which are never read`,
    );
  }
  if (isRunnerState(real, home)) {
    throw new WorkspaceFsError(
      "protected_path",
      "Agent Rishi's runner state (its lock file and journal) is never read or written",
    );
  }
}

/**
 * Refuse writing inside `.git` and an agent's own allow-list (`.cursor/cli.json`,
 * `.gemini/settings.json`, ...), whose rules would run tools without Agent Rishi asking (§11.2).
 * Also refuses the credential files, which are never written either. `places` are all the paths a
 * write concerns, relative to `realRoot`: a link stands for its target, and is itself replaced.
 */
export function assertWorkspaceWritable(
  realRoot: string,
  places: readonly string[],
  home: string,
): void {
  for (const rel of places) assertPlaceWritable(realRoot, rel);
  for (const rel of places) assertWorkspaceReadable(path.join(realRoot, rel), home);
}

function assertPlaceWritable(realRoot: string, rel: string): void {
  if (rel.split("/").some((part) => part.toLowerCase() === ".git")) {
    throw new WorkspaceFsError("protected_path", "Files inside .git are never written");
  }
  const owner = agentPermissionPath(rel, { cwd: realRoot })?.owner;
  if (owner) {
    throw new WorkspaceFsError(
      "agent_permission_file",
      `${rel} holds ${owner}'s own permissions, which Agent Rishi never writes`,
    );
  }
}
