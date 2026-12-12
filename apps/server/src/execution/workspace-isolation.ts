import { join, resolve } from "node:path";
import type { ExecutionTarget, Project } from "@agent-rishi/contracts";
import { badRequest } from "../services/errors";

export interface IsolatedProjectWorkspace {
  targetId: string;
  backend: ExecutionTarget["kind"];
  projectRoot: string;
  sessionWorktreePath: string;
  runnerHome: string;
}

/**
 * Compute the isolated workspace root and session worktree path for a project on its
 * authoritative `ExecutionTarget`, preventing cross-project directory collisions.
 */
export function resolveIsolatedProjectWorkspace(
  target: ExecutionTarget,
  project: Pick<Project, "id" | "slug" | "execution">,
  sessionId: string,
): IsolatedProjectWorkspace {
  const base = project.execution?.workspaceRootOverride ?? target.workspaceRoot;
  if (base.split(/[/\\]/).includes("..")) {
    throw badRequest(
      "Workspace root cannot contain '..' path traversal segments",
      "invalid_workspace_root",
    );
  }

  const folderName = `${project.slug}--${project.id.slice(0, 8)}`;
  const sessionFolder = sessionId.slice(0, 8);

  if (target.kind === "wsl" || target.kind === "ssh" || target.kind === "docker") {
    const cleanBase = base.replace(/\/+$/, "");
    const projectRoot = `${cleanBase}/${folderName}`;
    return {
      targetId: target.id,
      backend: target.kind,
      projectRoot,
      sessionWorktreePath: `${projectRoot}/sessions/${sessionFolder}`,
      runnerHome: `${projectRoot}/.runner`,
    };
  }

  const projectRoot = resolve(join(base, folderName));
  return {
    targetId: target.id,
    backend: target.kind,
    projectRoot,
    sessionWorktreePath: join(projectRoot, "sessions", sessionFolder),
    runnerHome: join(projectRoot, ".runner"),
  };
}
