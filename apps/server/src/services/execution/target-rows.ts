import { ExecutionTarget } from "@agent-rishi/contracts";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client";
import { projects } from "../../db/schema";
import { executionTargets } from "../../db/schema-execution";
import { badRequest } from "../errors";

export function validateWorkspaceRoot(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) throw badRequest("workspaceRoot cannot be empty", "invalid_workspace_root");
  const segments = trimmed.split(/[/\\]/);
  if (segments.includes("..")) {
    throw badRequest(
      "workspaceRoot cannot contain '..' path traversal segments",
      "invalid_workspace_root",
    );
  }
  const isAbsoluteUnix = trimmed.startsWith("/");
  const isHomeRelative = trimmed.startsWith("~/");
  const isWindowsDrive = /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!isAbsoluteUnix && !isHomeRelative && !isWindowsDrive) {
    throw badRequest(
      "workspaceRoot must be an absolute path or start with '~/'",
      "invalid_workspace_root",
    );
  }
  return trimmed;
}

type TargetRow = typeof executionTargets.$inferSelect;

export function rowToTarget(row: TargetRow): ExecutionTarget {
  const cfg = row.configJson ?? {};
  const claimed = row.kind === "local" && row.isolationLevel === "os_sandbox"; // until 0.11.1
  return ExecutionTarget.parse({
    id: row.id,
    name: row.name,
    kind: row.kind,
    isBuiltin: row.isBuiltin,
    workspaceRoot: row.workspaceRoot,
    wsl: row.kind === "wsl" ? (cfg.wsl ?? null) : null,
    ssh: row.kind === "ssh" ? (cfg.ssh ?? null) : null,
    docker: row.kind === "docker" ? (cfg.docker ?? null) : null,
    vaultSecretId: row.vaultSecretId ?? null,
    state: row.state,
    isolationLevel: claimed ? "app_guard_only" : row.isolationLevel,
    sandboxCapability: claimed ? null : (row.sandboxCapability ?? null),
    lastCheckedAt: row.lastCheckedAt ?? null,
    lastError: row.lastError ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** A registered target by id; null when there is none. */
export function findExecutionTarget(db: Db, id: string): ExecutionTarget | null {
  const row = db.select().from(executionTargets).where(eq(executionTargets.id, id)).get();
  return row ? rowToTarget(row) : null;
}

/**
 * A project's own workspace root after a change of its execution settings, if it has one: only a
 * WSL or SSH target keeps projects in one. A root from before a switch to another kind is dropped.
 */
export function workspaceRootFor(
  kind: ExecutionTarget["kind"],
  wanted: string | null | undefined,
  current: string | null | undefined,
): string | null {
  const remote = kind === "wsl" || kind === "ssh";
  if (!remote) {
    if (!wanted) return null;
    throw badRequest(
      "Only a project in a WSL or SSH target has a workspace root",
      "invalid_workspace_root",
    );
  }
  const root = wanted === undefined ? current : wanted;
  if (!root) return null;
  const path = validateWorkspaceRoot(root);
  if (!/^~?\/[\w./-]*$/.test(path)) {
    throw badRequest(
      "The workspace root must be a path on the target, without spaces",
      "invalid_workspace_root",
    );
  }
  return path;
}

/** Every workspace root on a WSL or SSH target: the targets' own and the projects' instead of it. */
export function remoteWorkspaceRoots(db: Db): string[] {
  const own = db
    .select({ root: executionTargets.workspaceRoot })
    .from(executionTargets)
    .where(inArray(executionTargets.kind, ["wsl", "ssh"]))
    .all();
  const chosen = db.select({ root: projects.workspaceRootOverride }).from(projects).all();
  return [...new Set([...own, ...chosen].flatMap(({ root }) => (root ? [root] : [])))];
}
