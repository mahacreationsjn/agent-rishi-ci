import {
  AddCheckoutFolderRequest,
  type ProjectFolderSyncResponse,
  SyncProjectFoldersRequest,
} from "@agent-rishi/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { jsonBody } from "./validate";

/**
 * `/api/projects/:id/folder-sync`: view status, sync now, and manage extra local/WSL checkout
 * folders (#167). User-only routes: no MCP tool, automation action, or repository file calls them.
 */
export function projectFolderSyncRoutes(s: AppServices) {
  return new Hono()
    .get("/:id/folder-sync", (c) =>
      c.json<ProjectFolderSyncResponse>(s.folderSync.status(c.req.param("id"))),
    )
    .post("/:id/folder-sync/sync", async (c) => {
      const raw = await c.req.json().catch(() => ({}));
      const parsed = SyncProjectFoldersRequest.safeParse(raw);
      return c.json<ProjectFolderSyncResponse>(
        await s.folderSync.syncNow(c.req.param("id"), { folderId: parsed.data?.folderId }),
      );
    })
    .post("/:id/folder-sync/folders", jsonBody(AddCheckoutFolderRequest), async (c) =>
      c.json(await s.folderSync.addFolder(c.req.param("id"), c.req.valid("json")), 201),
    )
    .delete("/:id/folder-sync/folders/:folderId", (c) => {
      s.folderSync.removeFolder(c.req.param("id"), c.req.param("folderId"));
      return c.json({ ok: true as const });
    });
}
