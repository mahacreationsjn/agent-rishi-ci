import { existsSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { relative, resolve, sep } from "node:path";
import type { Session } from "@agent-rishi/contracts";
import type { ArtifactService } from "../artifacts";
import { badRequest } from "../errors";
import { isInside } from "../files/path-guard";
import type { SessionRepo } from "../sessions/repo";

interface ReferenceDeps {
  artifacts: ArtifactService;
  repo: SessionRepo;
  /** Whether the session's agent has a temp folder of its own, and this one isn't its. */
  sandboxed?: (session: Session) => boolean;
}

/**
 * The real path of a reference image: in the working directory, the temp folder, or the artifacts
 * of a session in the same project. An agent never gets another project's images this way.
 */
export function referencePath(
  deps: ReferenceDeps,
  session: Session,
  cwd: string,
  path: string,
): string {
  const absolute = resolve(cwd, path);
  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    throw badRequest(`Reference image not found: ${path}`, "reference_not_found");
  }
  const real = realpathSync.native(absolute);
  const inside = (root: string) => existsSync(root) && isInside(realpathSync.native(root), real);
  // Artifacts first: their folder may itself be in the temp folder.
  const allowed = inside(deps.artifacts.rootDir)
    ? isProjectArtifact(deps, session, real)
    : inside(cwd) || (!deps.sandboxed?.(session) && inside(tmpdir()));
  if (!allowed) {
    throw badRequest(
      "Reference images must be inside your working directory, the temp folder or your project's artifacts",
      "reference_outside",
    );
  }
  return real;
}

function isProjectArtifact(
  { artifacts, repo }: ReferenceDeps,
  session: Session,
  real: string,
): boolean {
  // The orchestrator works in every project.
  if (session.role === "orchestrator") return true;
  // `<artifacts>/<session>/…`, or `shared` for those of no session.
  const [owner = ""] = relative(realpathSync.native(artifacts.rootDir), real).split(sep);
  if (owner === session.id) return true;
  const other = repo.find(owner)?.session;
  return other != null && other.projectId !== null && other.projectId === session.projectId;
}
