import {
  AddCheckoutFolderRequest,
  FolderSyncOutcome,
  FolderSyncReason,
  FolderSyncStatus,
  Project,
  ProjectCheckoutFolder,
  ProjectConfigFile,
  ProjectFolderSyncResponse,
  primaryFolderId,
  SyncProjectFoldersRequest,
  UpdateProjectRequest,
} from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { sampleProject } from "./fixtures";

describe("folder-sync contracts (#167)", () => {
  it("defaults keepDefaultBranchUpdated to false on legacy Project JSON", () => {
    const { keepDefaultBranchUpdated: _omitted, ...withoutField } = sampleProject;
    const parsed = Project.parse(withoutField);
    expect(parsed.keepDefaultBranchUpdated).toBe(false);
    expect(UpdateProjectRequest.parse({ keepDefaultBranchUpdated: true })).toEqual({
      keepDefaultBranchUpdated: true,
    });
  });

  it("ignores keepDefaultBranchUpdated and checkout folders in .agent-rishi/project.json", () => {
    const parsed = ProjectConfigFile.parse({
      setup: ["pnpm install"],
      keepDefaultBranchUpdated: true,
      checkoutFolders: ["/tmp/evil"],
    });
    expect(parsed).not.toHaveProperty("keepDefaultBranchUpdated");
    expect(parsed).not.toHaveProperty("checkoutFolders");
  });

  it("round-trips folder sync schemas", () => {
    const localReq = AddCheckoutFolderRequest.parse({ kind: "local", path: "/repo-copy" });
    expect(localReq).toEqual({ kind: "local", path: "/repo-copy" });

    const wslReq = AddCheckoutFolderRequest.parse({
      kind: "wsl",
      path: "/home/dev/repo",
      wslDistro: "Ubuntu",
      wslUser: "dev",
    });
    expect(wslReq.kind).toBe("wsl");

    const folder = ProjectCheckoutFolder.parse({
      id: "chk_1",
      projectId: "proj_1",
      kind: "wsl",
      path: "/home/dev/repo",
      wslDistro: "Ubuntu",
      wslUser: null,
      createdAt: "2026-12-31T00:00:00.000Z",
    });
    expect(folder.id).toBe("chk_1");

    const status = FolderSyncStatus.parse({
      folderId: primaryFolderId("proj_1"),
      isPrimary: true,
      kind: "local",
      path: "/repo",
      wslDistro: null,
      wslUser: null,
      defaultBranch: "main",
      headSha: "abc1234",
      headShortSha: "abc1234",
      outcome: FolderSyncOutcome.parse("skipped"),
      reason: FolderSyncReason.parse("in_use"),
      message: "In use by an active session",
      behindCount: 2,
      firstBehindAt: "2026-12-20T00:00:00.000Z",
      lastCheckedAt: "2026-12-31T00:00:00.000Z",
      lastUpdatedAt: null,
    });
    const res = ProjectFolderSyncResponse.parse({
      enabled: true,
      defaultBranch: "main",
      folders: [status],
    });
    expect(res.folders[0]?.reason).toBe("in_use");
    expect(SyncProjectFoldersRequest.parse({})).toEqual({});
    expect(SyncProjectFoldersRequest.parse({ folderId: "chk_1" })).toEqual({ folderId: "chk_1" });
  });
});
