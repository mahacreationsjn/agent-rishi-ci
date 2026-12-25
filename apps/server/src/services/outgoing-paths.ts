import { existsSync, lstatSync, readlinkSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { forbidden, notFound } from "./errors";
import { isInside, realPathOf } from "./files/path-guard";
import { assertNotSecret } from "./secret-files";
import { type WorkspaceFs, workspaceHttpError } from "./workspace-fs/workspace-fs";

/**
 * Files an agent names by path that leave Agent Rishi's hands: shared to the chat (`share_to_chat`),
 * where `attach_evidence` can publish them, or uploaded into a web page (`browser_upload`), which
 * can send them anywhere. One rule for all of them, so they can't drift apart: only a file from
 * the session's own folders, and never a secrets file (`assertNotSecret`, §15).
 */

/** What happens to the file, for messages: "can be shared", "can be uploaded". */
export type OutgoingUse = "shared" | "uploaded" | "attached";

export interface LocalOutgoingOptions {
  /** The session's working folder: relative paths resolve against it. */
  cwd: string;
  /** The session's own Agent Rishi artifacts (screenshots, shared files). */
  artifactsDir: string;
  /** Agent Rishi's data folder, whose credential files are refused. */
  home?: string;
  /** The agent sandbox gave it a temp folder of its own: this computer's isn't its to send. */
  sandboxed?: boolean;
  use: OutgoingUse;
}

const NETWORK = /^[\\/]{2}/;

/**
 * Whether looking `file` up would reach another machine (`\\\\host\\share`, Windows only), which
 * signs in there with the user's account: said by its text and by its links, before anything opens
 * it. A session whose own folder is there (a WSL project) may use that folder.
 */
function leadsToNetwork(file: string, folders: readonly string[]): boolean {
  if (process.platform !== "win32") return false;
  const root = folders.find((folder) => isInside(folder, file));
  if (!root) return NETWORK.test(file);
  let at = resolve(root);
  for (const part of relative(at, file).split(sep)) {
    at = join(at, part);
    try {
      if (lstatSync(at).isSymbolicLink() && NETWORK.test(readlinkSync(at))) return true;
    } catch {
      return false; // Not there: nothing to follow.
    }
  }
  return false;
}

/**
 * Whether `real` is in Agent Rishi's data folder, but not in the session's own folder there: a
 * project may be the folder around it, and its database and journal hold every session's work.
 */
export function isAgentRishisOwn(
  real: string,
  roots: readonly string[],
  home: string | undefined,
): boolean {
  const own = home && realPathOf(home);
  if (!own || !isInside(own, real)) return false;
  return !roots.some((root) => root !== own && isInside(own, root) && isInside(root, real));
}

/**
 * A file on this machine (a home-runner session): `path` is absolute or relative to `cwd`, and
 * its real path (links, junctions and short names resolved) must be a file inside the working
 * folder, the temp folder or the session's artifacts, and no secrets file. Returns that real
 * path; the caller reads or sends that one, never the path it was given.
 */
export function localOutgoingFile(path: string, opts: LocalOutgoingOptions): string {
  const absolute = resolve(opts.cwd, path);
  const outside = () =>
    forbidden(
      `Only files inside your working directory, the temp folder or your own Agent Rishi artifacts can be ${opts.use}`,
      "path_outside_root",
    );
  const folders = [opts.cwd, ...(opts.sandboxed ? [] : [tmpdir()]), opts.artifactsDir];
  if (leadsToNetwork(absolute, folders)) throw outside();
  const real = existsSync(absolute) && statSync(absolute).isFile() && realPathOf(absolute);
  if (!real) throw notFound(`File not found: ${path}`, "file_not_found");
  const roots = folders.flatMap((p) => realPathOf(p) ?? []);
  if (!roots.some((root) => isInside(root, real))) throw outside();
  assertNotSecret({ realPath: real, paths: [path], names: [] }, opts.home);
  if (isAgentRishisOwn(real, roots, opts.home)) throw outside();
  return real;
}

/**
 * A file in a workspace on another runner's disk (`docs/remote-runners.md` §10), checked through
 * the runner: only files inside the workspace (the server's temp folder and artifacts are no
 * place a sandboxed agent can write), and no secrets file by the path given or its real path.
 * Returns the file's absolute real path on that runner's machine.
 */
export async function remoteOutgoingFile(
  files: WorkspaceFs,
  path: string,
  opts: { home?: string; use: OutgoingUse },
): Promise<string> {
  try {
    const info = await files.stat(path);
    if (!info.exists || info.kind !== "file") {
      throw notFound(`File not found: ${path}`, "file_not_found");
    }
    assertNotSecret({ paths: [path, info.realPath], names: [] }, opts.home);
    return files.pathOf(info.realPath);
  } catch (error) {
    throw workspaceHttpError(error, {
      path_outside_root: {
        code: "path_outside_root",
        message: `Only files inside your working directory (${files.root}) can be ${opts.use} from this runner`,
      },
      not_found: { code: "file_not_found", message: `File not found: ${path}` },
    });
  }
}
