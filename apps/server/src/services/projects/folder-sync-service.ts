import { randomUUID } from "node:crypto";
import {
  ACTIVE_SESSION_STATUSES,
  type AddCheckoutFolderRequest,
  type GitHubRepo,
  type GithubPr,
  type Project,
  type ProjectCheckoutFolder,
  type ProjectFolderSyncResponse,
  primaryFolderId,
  type RawEventEnvelope,
} from "@agent-rishi/contracts";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client";
import { projectCheckoutFolders, projectFolderSyncState, sessions } from "../../db/schema";
import type { EventStore } from "../../events/store";
import { badRequest, conflict, errorMessage, notFound } from "../errors";
import type { Exec } from "../exec";
import type { InboxService } from "../inbox-service";
import {
  canonicalFolderKey,
  type FolderGitOptions,
  type FolderTarget,
  isPathInsideFolder,
  isWslUncPrefix,
  normalizeFolderTarget,
  normalizeWslPath,
  parseWslUncPath,
  validateLocalFolderPath,
  validateWslFolderPath,
  validateWslName,
} from "./folder-sync-exec";
import { readFolderOrigin, verifyFolderRepository } from "./folder-sync-inspect";
import { type FolderSyncAttemptResult, syncCheckoutFolder } from "./folder-sync-run";
import {
  type FolderEntry,
  folderBehindInboxId,
  listFolderEntries,
  readFolderStatuses,
  recordFolderSyncResult,
  settleBehindNotice,
} from "./folder-sync-store";
import type { ProjectService } from "./project-service";

export { folderBehindInboxId };

export interface FolderSyncServiceDeps {
  db: Db;
  store: EventStore;
  projects: Pick<ProjectService, "get" | "list">;
  inbox: InboxService;
  exec: Exec;
  /** True when another Agent Rishi operation (e.g. redetector) is using this project/folder. */
  isProjectBusy?: (projectId: string) => boolean;
  /** Minimum interval between automatic regular-sync runs for a project (default 60 s). */
  regularSyncIntervalMs?: number;
  /** Clock override for tests. */
  now?: () => number;
  /** Optional git/wsl command overrides for tests. */
  gitOpts?: FolderGitOptions;
  /** Optional test hook invoked right before the pre-merge re-check. */
  beforeMergeCheck?: () => Promise<void> | void;
  log?: (message: string) => void;
}

const IN_USE_STATUSES = [...ACTIVE_SESSION_STATUSES, "cancelling"] as const;
const DEFAULT_REGULAR_SYNC_MS = 60_000;

/** Construct a `FolderSyncService` with its standard server wiring. */
export const createFolderSync = (deps: FolderSyncServiceDeps) => new FolderSyncService(deps);

/**
 * Keeps project checkout folders' default branch up to date via strict, hook-free fast-forward
 * only (#167). Only a person toggles the setting or adds/removes folders.
 */
export class FolderSyncService {
  private unsubscribe: (() => void) | undefined;
  private stopped = true;
  private isProjectBusy: ((projectId: string) => boolean) | undefined;
  private readonly running = new Map<string, Promise<FolderSyncAttemptResult>>();
  private readonly lastRegularAt = new Map<string, number>();

  constructor(private readonly deps: FolderSyncServiceDeps) {
    this.isProjectBusy = deps.isProjectBusy;
  }

  /** Register a check for other Agent Rishi operations working in a project's folder. */
  setProjectBusy(fn: (projectId: string) => boolean): void {
    this.isProjectBusy = fn;
  }

  start(): void {
    this.stopped = false;
    this.unsubscribe ??= this.deps.store.subscribe((events) => this.onEvents(events));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await Promise.allSettled([...this.running.values()]);
  }

  /** Status for the project's primary folder and all user-added checkout folders. */
  status(projectId: string): ProjectFolderSyncResponse {
    const project = this.deps.projects.get(projectId);
    const defaultBranch = this.defaultBranchOf(project);
    return {
      enabled: project.keepDefaultBranchUpdated,
      defaultBranch,
      folders: readFolderStatuses(this.deps.db, project, defaultBranch),
    };
  }

  /** Add one local or WSL checkout folder after verifying it belongs to the same repository. */
  async addFolder(
    projectId: string,
    req: AddCheckoutFolderRequest,
  ): Promise<ProjectCheckoutFolder> {
    const project = this.deps.projects.get(projectId);
    let target: FolderTarget;
    if (req.kind === "wsl") {
      const err =
        validateWslName(req.wslDistro, "WSL distribution") ??
        (req.wslUser ? validateWslName(req.wslUser, "WSL username") : null) ??
        validateWslFolderPath(req.path);
      if (err) throw badRequest(err, "invalid_folder");
      target = {
        kind: "wsl",
        path: normalizeWslPath(req.path),
        wslDistro: req.wslDistro,
        wslUser: req.wslUser ?? null,
      };
    } else {
      const parsedUnc =
        (this.deps.gitOpts?.platform ?? process.platform) === "win32"
          ? parseWslUncPath(req.path)
          : null;
      if (parsedUnc) {
        target = {
          kind: "wsl",
          path: parsedUnc.linuxPath,
          wslDistro: parsedUnc.distro,
          wslUser: null,
        };
      } else if (
        (this.deps.gitOpts?.platform ?? process.platform) === "win32" &&
        isWslUncPrefix(req.path)
      ) {
        throw badRequest("Invalid WSL network path", "invalid_folder");
      } else {
        const err = validateLocalFolderPath(req.path);
        if (err) throw badRequest(err, "invalid_folder");
        target = { kind: "local", path: req.path, wslDistro: null, wslUser: null };
      }
    }

    const key = canonicalFolderKey(target);
    const exists = listFolderEntries(this.deps.db, project).some(
      (e) => canonicalFolderKey(e) === key,
    );
    if (exists) throw conflict("This folder is already tracked for this project", "folder_exists");

    const expected = await this.expectedRepository(project);
    const verified = await verifyFolderRepository(
      this.deps.exec,
      target,
      expected,
      this.deps.gitOpts,
    );
    if (!verified.ok) throw badRequest(verified.message, verified.reason);

    const record: ProjectCheckoutFolder = {
      id: `chk_${randomUUID().slice(0, 12)}`,
      projectId,
      kind: target.kind,
      path: target.path,
      wslDistro: target.wslDistro,
      wslUser: target.wslUser,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.deps.db.insert(projectCheckoutFolders).values(record).run();
    return record;
  }

  /** Remove a user-added checkout folder and settle any open behind notice for it. */
  removeFolder(projectId: string, folderId: string): void {
    this.deps.projects.get(projectId);
    if (folderId === primaryFolderId(projectId)) {
      throw badRequest("The project's own folder cannot be removed", "cannot_remove_primary");
    }
    const row = this.deps.db
      .select()
      .from(projectCheckoutFolders)
      .where(
        and(
          eq(projectCheckoutFolders.id, folderId),
          eq(projectCheckoutFolders.projectId, projectId),
        ),
      )
      .get();
    if (!row) throw notFound(`Folder not found: ${folderId}`, "folder_not_found");
    this.deps.db
      .delete(projectCheckoutFolders)
      .where(eq(projectCheckoutFolders.id, folderId))
      .run();
    this.deps.db
      .delete(projectFolderSyncState)
      .where(eq(projectFolderSyncState.folderId, folderId))
      .run();
    settleBehindNotice(this.deps.inbox, folderId, "folder removed");
  }

  /** Sync a project's folders now under all safety rules, even when the setting is off. */
  async syncNow(
    projectId: string,
    opts: { folderId?: string } = {},
  ): Promise<ProjectFolderSyncResponse> {
    const project = this.deps.projects.get(projectId);
    const entries = listFolderEntries(this.deps.db, project).filter(
      (e) => !opts.folderId || e.folderId === opts.folderId,
    );
    if (opts.folderId && entries.length === 0) {
      throw notFound(`Folder not found: ${opts.folderId}`, "folder_not_found");
    }
    const defaultBranch = this.defaultBranchOf(project);
    if (!defaultBranch) {
      const nowIso = new Date(this.now()).toISOString();
      for (const entry of entries) {
        recordFolderSyncResult(
          this.deps.db,
          this.deps.inbox,
          project,
          entry,
          null,
          {
            outcome: "skipped",
            reason: "no_default_branch",
            message: "No default branch configured",
            headSha: null,
            behindCount: null,
            updated: false,
          },
          nowIso,
        );
      }
      return this.status(projectId);
    }
    const expected = await this.expectedRepository(project);
    await Promise.all(entries.map((e) => this.syncEntry(project, e, defaultBranch, expected)));
    return this.status(projectId);
  }

  /** Called by `GithubSync` after a successful regular poll; throttled to `regularSyncIntervalMs`. */
  onRegularSync(projectId: string): void {
    if (this.stopped) return;
    let project: Project;
    try {
      project = this.deps.projects.get(projectId);
    } catch {
      return;
    }
    if (!project.keepDefaultBranchUpdated || project.archivedAt !== null) return;
    const now = this.now();
    const interval = this.deps.regularSyncIntervalMs ?? DEFAULT_REGULAR_SYNC_MS;
    if (now - (this.lastRegularAt.get(projectId) ?? 0) < interval) return;
    this.lastRegularAt.set(projectId, now);
    void this.syncNow(projectId).catch((error: unknown) =>
      this.deps.log?.(`folder sync ${project.name}: ${errorMessage(error)}`),
    );
  }

  /** Subscribe to ALL `pr.merged` events (including PRs merged on GitHub without a session). */
  private onEvents(events: RawEventEnvelope[]): void {
    const projectIds = new Set<string>();
    for (const e of events) {
      if (e.type !== "pr.merged") continue;
      const payload = e.payload as { pr?: GithubPr };
      if (payload.pr?.projectId) projectIds.add(payload.pr.projectId);
    }
    if (projectIds.size === 0) return;
    setImmediate(() => {
      if (this.stopped) return;
      for (const projectId of projectIds) {
        let project: Project;
        try {
          project = this.deps.projects.get(projectId);
        } catch {
          continue;
        }
        if (!project.keepDefaultBranchUpdated || project.archivedAt !== null) continue;
        void this.syncNow(projectId).catch((error: unknown) =>
          this.deps.log?.(`folder sync after merge ${project.name}: ${errorMessage(error)}`),
        );
      }
    });
  }

  private async syncEntry(
    project: Project,
    entry: FolderEntry,
    defaultBranch: string,
    expected: { github: GitHubRepo | null; primaryOriginUrl: string | null },
  ): Promise<FolderSyncAttemptResult> {
    const key = canonicalFolderKey(entry);
    const inFlight = this.running.get(key);
    if (inFlight) return inFlight;
    const run = syncCheckoutFolder(
      {
        exec: this.deps.exec,
        github: expected.github,
        primaryOriginUrl: expected.primaryOriginUrl,
        inUseReason: (folder) => this.inUseReason(entry.projectId, folder),
        beforeMergeCheck: this.deps.beforeMergeCheck,
        gitOpts: this.deps.gitOpts,
      },
      entry,
      defaultBranch,
    )
      .then((result) => {
        recordFolderSyncResult(
          this.deps.db,
          this.deps.inbox,
          project,
          entry,
          defaultBranch,
          result,
          new Date(this.now()).toISOString(),
        );
        return result;
      })
      .finally(() => {
        this.running.delete(key);
      });
    this.running.set(key, run);
    return run;
  }

  /** True when an active/cancelling session (across ALL projects) or tracked op works in `folder`. */
  private inUseReason(projectId: string, folder: FolderTarget): string | null {
    const active = this.deps.db
      .select({ cwd: sessions.cwd, status: sessions.status })
      .from(sessions)
      .where(inArray(sessions.status, [...IN_USE_STATUSES]))
      .all();
    if (active.some((s) => isPathInsideFolder(folder, s.cwd))) {
      return "In use by an active session";
    }
    if (this.isProjectBusy?.(projectId)) return "In use by an Agent Rishi check";
    return null;
  }

  private defaultBranchOf(project: Project): string | null {
    return project.kind === "github" ? project.github.defaultBranch : project.defaultBranch;
  }

  private async expectedRepository(project: Project) {
    if (project.kind === "github") return { github: project.github, primaryOriginUrl: null };
    const primary = normalizeFolderTarget(
      { kind: "local", path: project.path, wslDistro: null, wslUser: null },
      this.deps.gitOpts?.platform ?? process.platform,
    );
    const origin = await readFolderOrigin(this.deps.exec, primary, this.deps.gitOpts);
    return { github: null, primaryOriginUrl: origin.ok ? origin.originUrl : null };
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
