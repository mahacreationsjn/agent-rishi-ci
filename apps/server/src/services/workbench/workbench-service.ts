import {
  type Checkpoint,
  type DiffResult,
  type DiffScope,
  type GitCommitRequest,
  type GitCommitResponse,
  type GitPushRequest,
  type GitPushResponse,
  type GitStatusResponse,
  type Project,
  type RestoreFilesRequest,
  type RestoreFilesResponse,
  rolledBackTurns,
  type Session,
} from "@agent-rishi/contracts";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { checkpoints } from "../../db/schema";
import { badRequest, conflict, notFound, type ServiceError } from "../errors";
import type { GitBroker } from "../git-broker";
import { githubCloneUrl } from "../git-broker";
import { sameRealPath } from "../projects/detect";
import type { ProjectService } from "../projects/project-service";
import {
  clonesWorkspaces,
  type RunnerDeps,
  type RunnerPort,
  runnerForSession,
  toServiceError,
} from "../runner-port";
import type { SessionRepo } from "../sessions/repo";
import { sessionWorkdir } from "../sessions/workdir";
import { statsFromPatch, toDiffFiles } from "./diff-files";

const GIT_TIMEOUT_MS = 120_000;

function rethrow(error: unknown): never {
  throw toServiceError(error);
}

/**
 * Checkpoints, diffs and git for a session's worktree (§9, §12.3), backed by the `checkpoint.*`
 * and `git.*` commands of the runner that hosts it. Turn diffs compare consecutive
 * checkpoints; the session diff compares the baseline with the live working tree, and a
 * compare diff another session's latest checkpoint with it.
 */
export class WorkbenchService {
  constructor(
    private readonly deps: RunnerDeps & {
      db: Db;
      repo: SessionRepo;
      /** With `git`: the push credential for a runner that doesn't share this disk (§9.2). */
      projects?: Pick<ProjectService, "get">;
      git?: GitBroker;
    },
  ) {}

  /** The runner that hosts the session's worktree. */
  private runner(sessionId: string): RunnerPort {
    return runnerForSession(this.deps, sessionId);
  }

  /**
   * Why a session has no checkpoints. The runner writes none in a folder that isn't a git
   * repository (§9), so a session in the folder of such a project (`Project.isGitRepo`) never
   * gets any: 409 `not_a_repo`, as its git requests answer. Otherwise they are still to come
   * (409 `no_checkpoints`). A worktree or a sandbox's clone is a git repository whatever the
   * project folder is.
   */
  private noCheckpoints(session: Session): ServiceError {
    const project = this.inProjectFolder(session);
    if (project && !project.isGitRepo) {
      return conflict(
        `${workdir(session)} is not a git repository, so Agent Rishi keeps no checkpoints of this session`,
        "not_a_repo",
      );
    }
    return conflict("This session has no checkpoints yet", "no_checkpoints");
  }

  /** The session's project when the session runs in the project folder itself. */
  private inProjectFolder(session: Session): Project | null {
    if (session.worktreePath || !session.projectId || !this.deps.projects) return null;
    let project: Project;
    try {
      project = this.deps.projects.get(session.projectId);
    } catch {
      return null; // a removed project
    }
    return sameRealPath(session.cwd, project.path) ? project : null;
  }

  checkpoints(sessionId: string): Checkpoint[] {
    this.deps.repo.get(sessionId);
    return this.deps.db
      .select()
      .from(checkpoints)
      .where(eq(checkpoints.sessionId, sessionId))
      .orderBy(asc(checkpoints.index))
      .all();
  }

  /**
   * The turns a diff can be picked from, named by their number in the session: a checkpoint's
   * own number differs once one failed to write or a rollback wrote its own (§9).
   */
  private turnList(session: Session, all: Checkpoint[]): DiffResult["turns"] {
    const ids = this.deps.repo.rootTurnIds(session);
    const gone = rolledBackTurns(session);
    return all.flatMap(({ turnId, index, createdAt, lostAt }) => {
      if (turnId === null) return [];
      const n = ids.indexOf(turnId) + 1 || index;
      const label = gone.has(turnId)
        ? `Turn ${n} (rolled back)`
        : lostAt
          ? `Turn ${n} (lost)`
          : `Turn ${n}`;
      return [{ id: turnId, index, label, at: createdAt, ...(lostAt ? { lost: true } : {}) }];
    });
  }

  async diff(sessionId: string, scope: DiffScope): Promise<DiffResult> {
    const session = this.deps.repo.get(sessionId);
    const cwd = workdir(session);
    const all = this.checkpoints(sessionId);
    const turns = this.turnList(session, all);

    if (scope.kind === "uncommitted") {
      const result = await this.runner(sessionId)
        .request({ name: "git.diff", cwd, fromRef: "HEAD" }, GIT_TIMEOUT_MS)
        .catch(rethrow);
      return {
        scope,
        turns,
        files: toDiffFiles(result.diff, result.files ?? statsFromPatch(result.diff)),
      };
    }
    if (scope.kind === "compare") {
      return { scope, turns, ...(await this.compare(session, cwd, scope.sessionId)) };
    }
    if (all.length === 0) throw this.noCheckpoints(session);
    let from: number;
    let to: number | undefined;
    if (scope.kind === "session") {
      from = all.find((c) => !c.lostAt)?.index ?? all[0]?.index ?? 0;
    } else {
      const target = all.find((c) => c.turnId === scope.turnId);
      if (!target) throw notFound("No checkpoint for that turn", "checkpoint_not_found");
      if (target.lostAt) {
        return {
          scope,
          turns,
          files: [],
          lostReason: target.lostReason ?? "damaged after an unclean stop",
        };
      }
      const previous = all.filter((c) => c.index < target.index && !c.lostAt).at(-1);
      from = previous?.index ?? target.index;
      to = target.index;
    }
    const result = await this.runner(sessionId)
      .request(
        {
          name: "checkpoint.diff",
          cwd,
          sessionId,
          from,
          to,
          fromCommit: all.find((c) => c.index === from)?.commit,
          toCommit: all.find((c) => c.index === to)?.commit,
        },
        GIT_TIMEOUT_MS,
      )
      .catch(rethrow);
    return { scope, turns, files: toDiffFiles(result.diff, result.files) };
  }

  /**
   * Another session's latest checkpoint against this session's working tree (§12.3): `+` lines
   * are this session's, `−` lines the other's. Both must be in one project on one runner, where
   * worktrees share the repository's refs and objects, so the other's checkpoint commit is
   * readable from this worktree.
   */
  private async compare(
    session: Session,
    cwd: string,
    otherId: string,
  ): Promise<Pick<DiffResult, "files" | "against">> {
    if (otherId === session.id) {
      throw badRequest("Pick another session to compare with", "compare_same_session");
    }
    const other = this.deps.repo.get(otherId);
    const name = other.title ?? other.purpose;
    if (!session.projectId || other.projectId !== session.projectId) {
      throw badRequest(
        "Only sessions of the same project can be compared",
        "compare_other_project",
      );
    }
    const runner = this.runner(session.id);
    // Sessions on one WSL or SSH target share a runner, but each has a clone of its own.
    if (this.runner(other.id) !== runner || clonesWorkspaces(runner)) {
      throw conflict(
        `"${name}" runs on another runner, so its code can't be compared with this session's`,
        "compare_other_runner",
      );
    }
    const latest = this.checkpoints(other.id).at(-1);
    if (!latest) throw conflict(`"${name}" has no checkpoints yet`, "no_checkpoints");
    const result = await runner
      .request({ name: "git.diff", cwd, fromRef: latest.commit }, GIT_TIMEOUT_MS)
      .catch(rethrow);
    return {
      files: toDiffFiles(result.diff, result.files ?? statsFromPatch(result.diff)),
      against: { sessionId: other.id, index: latest.index, at: latest.createdAt },
    };
  }

  /** Restore files to a checkpoint; `turnId` means the state before that turn (skips lost ones). */
  async restore(sessionId: string, req: RestoreFilesRequest): Promise<RestoreFilesResponse> {
    const session = this.deps.repo.get(sessionId);
    const all = this.checkpoints(sessionId);
    let index = req.index;
    if (req.turnId !== undefined) {
      const target = all.find((c) => c.turnId === req.turnId);
      if (!target) throw notFound("No checkpoint for that turn", "checkpoint_not_found");
      index = all.filter((c) => c.index < target.index && !c.lostAt).at(-1)?.index;
      if (index === undefined) throw badRequest("No checkpoint before that turn", "no_baseline");
    }
    if (index === undefined) throw badRequest("Pass turnId or index");
    const chosen = all.find((c) => c.index === index);
    if (chosen?.lostAt) {
      throw conflict(
        "This checkpoint was damaged after an unclean stop and moved aside; pick an earlier checkpoint",
        "checkpoint_lost",
      );
    }
    const result = await this.runner(sessionId)
      .request(
        {
          name: "checkpoint.restoreFiles",
          cwd: workdir(session),
          sessionId,
          index,
          commit: this.deps.repo.recordedCheckpoint({ sessionId, index }).commit,
          paths: req.paths,
        },
        GIT_TIMEOUT_MS,
      )
      .catch(rethrow);
    return { index, ...result };
  }

  async status(sessionId: string): Promise<GitStatusResponse> {
    const session = this.deps.repo.get(sessionId);
    const result = await this.runner(sessionId)
      .request({ name: "git.status", cwd: workdir(session) }, GIT_TIMEOUT_MS)
      .catch(rethrow);
    return { ...result, baseBranch: session.baseBranch };
  }

  async commit(sessionId: string, req: GitCommitRequest): Promise<GitCommitResponse> {
    const session = this.deps.repo.get(sessionId);
    return this.runner(sessionId)
      .request({ name: "git.commit", cwd: workdir(session), ...req }, GIT_TIMEOUT_MS)
      .catch(rethrow);
  }

  async push(sessionId: string, req: GitPushRequest): Promise<GitPushResponse> {
    const session = this.deps.repo.get(sessionId);
    const runner = this.runner(sessionId);
    // The token goes with a push to the session's own `origin` only, never to another remote.
    const toOrigin = (req.remote ?? "origin") === "origin";
    const project =
      toOrigin && session.projectId ? (this.deps.projects?.get(session.projectId) ?? null) : null;
    // Only the session's own branch goes out, to the project's own repository: the agent can have
    // checked out another, and set `origin` to another place.
    const branch = session.branch ?? undefined;
    if (branch) {
      const at = await runner
        .request({ name: "git.status", cwd: workdir(session) }, GIT_TIMEOUT_MS)
        .catch(rethrow);
      if (at.branch !== branch) {
        throw conflict(
          `The worktree is on ${at.branch ?? "no branch"}, not on the session's branch ${branch}. Check that branch out first.`,
          "other_branch",
        );
      }
    }
    const github = project?.kind === "github" ? project.github : null;
    const repository = github ? githubCloneUrl(github.owner, github.repo) : undefined;
    const credential = await this.deps.git?.credentialForProject(runner, project);
    return runner
      .request(
        {
          name: "git.push",
          cwd: workdir(session),
          remote: req.remote,
          ...(branch ? { branch } : {}),
          ...(repository ? { repository } : {}),
          forceWithLease: req.forceWithLease,
          ...(credential ? { credential } : {}),
        },
        GIT_TIMEOUT_MS,
      )
      .catch(rethrow);
  }
}

/** Directory git commands run in: the session's worktree, else its cwd. */
export function workdir(session: Session): string {
  return sessionWorkdir(session);
}
