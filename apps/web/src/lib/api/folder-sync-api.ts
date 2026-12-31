import {
  type AddCheckoutFolderRequest,
  ProjectCheckoutFolder,
  ProjectFolderSyncResponse,
  type SyncProjectFoldersRequest,
} from "@agent-rishi/contracts";
import type { Fetcher } from "./http";

/** `/api/projects/:id/folder-sync` (#167). */
export interface FolderSyncApi {
  status(projectId: string): Promise<ProjectFolderSyncResponse>;
  sync(projectId: string, req?: SyncProjectFoldersRequest): Promise<ProjectFolderSyncResponse>;
  addFolder(projectId: string, req: AddCheckoutFolderRequest): Promise<ProjectCheckoutFolder>;
  removeFolder(projectId: string, folderId: string): Promise<void>;
}

export function httpFolderSyncApi(http: Fetcher): FolderSyncApi {
  const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/folder-sync`;
  return {
    status: (projectId) => http.get(base(projectId), (v) => ProjectFolderSyncResponse.parse(v)),
    sync: (projectId, req) =>
      http.post(`${base(projectId)}/sync`, req ?? {}, (v) => ProjectFolderSyncResponse.parse(v)),
    addFolder: (projectId, req) =>
      http.post(`${base(projectId)}/folders`, req, (v) => ProjectCheckoutFolder.parse(v)),
    async removeFolder(projectId, folderId) {
      await http.call("DELETE", `${base(projectId)}/folders/${encodeURIComponent(folderId)}`);
    },
  };
}
