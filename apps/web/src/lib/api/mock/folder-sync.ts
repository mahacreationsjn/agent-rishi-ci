import {
  type FolderSyncStatus,
  type ProjectFolderSyncResponse,
  primaryFolderId,
} from "@agent-rishi/contracts";
import type { FolderSyncApi } from "../folder-sync-api";
import { uid } from "./live";
import type { MockWorld } from "./world";

/** In-memory mock implementation of `FolderSyncApi` for mock dev mode. */
export function mockFolderSyncApi(world: MockWorld): FolderSyncApi {
  const extras = new Map<string, FolderSyncStatus[]>();
  const listFor = (projectId: string): ProjectFolderSyncResponse => {
    const project = world.snapshot.projects.find((p) => p.id === projectId);
    const defaultBranch =
      project?.kind === "github" ? project.github.defaultBranch : (project?.defaultBranch ?? null);
    const primary: FolderSyncStatus = {
      folderId: primaryFolderId(projectId),
      isPrimary: true,
      kind: "local",
      path: project?.path ?? "/repo",
      wslDistro: null,
      wslUser: null,
      defaultBranch,
      headSha: "abcdef1234567890abcdef1234567890abcdef12",
      headShortSha: "abcdef1",
      outcome: "already_current",
      reason: null,
      message: "Up to date",
      behindCount: 0,
      firstBehindAt: null,
      lastCheckedAt: new Date().toISOString(),
      lastUpdatedAt: new Date().toISOString(),
    };
    return {
      enabled: project?.keepDefaultBranchUpdated ?? false,
      defaultBranch,
      folders: [primary, ...(extras.get(projectId) ?? [])],
    };
  };
  return {
    status: async (projectId) => listFor(projectId),
    sync: async (projectId) => listFor(projectId),
    addFolder: async (projectId, req) => {
      const id = uid("chk");
      const now = new Date().toISOString();
      const folder = {
        id,
        projectId,
        kind: req.kind,
        path: req.path,
        wslDistro: req.kind === "wsl" ? req.wslDistro : null,
        wslUser: req.kind === "wsl" ? (req.wslUser ?? null) : null,
        createdAt: now,
      };
      const status: FolderSyncStatus = {
        folderId: id,
        isPrimary: false,
        kind: folder.kind,
        path: folder.path,
        wslDistro: folder.wslDistro,
        wslUser: folder.wslUser,
        defaultBranch: listFor(projectId).defaultBranch,
        headSha: null,
        headShortSha: null,
        outcome: null,
        reason: null,
        message: "Not checked yet",
        behindCount: null,
        firstBehindAt: null,
        lastCheckedAt: null,
        lastUpdatedAt: null,
      };
      extras.set(projectId, [...(extras.get(projectId) ?? []), status]);
      return folder;
    },
    removeFolder: async (projectId, folderId) => {
      extras.set(
        projectId,
        (extras.get(projectId) ?? []).filter((f) => f.folderId !== folderId),
      );
    },
  };
}
