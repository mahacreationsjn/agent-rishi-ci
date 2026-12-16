import type {
  HandoffPreviewRequest,
  HandoffPreviewResponse,
  ProviderInfo,
  RollbackSessionResponse,
  SendReviewResponse,
  Session,
} from "@agent-rishi/contracts";
import { type RunnerPort, runnerForSession } from "../runner-port";
import { assertProjectActive } from "./archived-project";
import { previewHandoff } from "./handoff";
import type { SessionRepo } from "./repo";
import { sendReview } from "./review-send";
import { rollBack, rollbackRefusal } from "./rollback";
import type { SessionService, SessionServiceDeps } from "./session-service";

const BUSY = new Set<Session["status"]>(["running", "waiting", "starting"]);

/** Another session working in `session`'s folder right now (a reviewer in a builder's worktree). */
function folderBusy(repo: SessionRepo, session: Session): boolean {
  const cwd = session.worktreePath ?? session.cwd;
  return repo
    .list({ projectId: session.projectId ?? undefined })
    .some((s) => s.id !== session.id && BUSY.has(s.status) && (s.worktreePath ?? s.cwd) === cwd);
}

/**
 * What a user does with a session's finished work besides continuing it (§9): read a handoff's
 * brief before it is sent, send a review's findings back, and roll the conversation back.
 */
export class SessionFollowups {
  constructor(
    private readonly deps: SessionServiceDeps,
    private readonly sessions: Pick<SessionService, "send" | "whileIdle">,
  ) {}

  /** The brief a handoff would send, to edit before it is sent; creates nothing. */
  async previewHandoff(id: string, req: HandoffPreviewRequest): Promise<HandoffPreviewResponse> {
    const { repo, projects, utility, projectChecks } = this.deps;
    const projectId = repo.get(id).projectId;
    if (projectId) await projectChecks?.current(projectId);
    return previewHandoff({ repo, projects, runner: this.runnerOf(id), utility }, id, req);
  }

  /** Send a review's findings to the session it reviewed, once per verdict. */
  sendReview(reviewId: string): Promise<SendReviewResponse> {
    return sendReview(
      {
        repo: this.deps.repo,
        send: (id, req, from) => this.sessions.send(id, req, from),
        providerName: (s) => this.provider(s)?.displayName ?? s.provider,
      },
      reviewId,
    );
  }

  /** Take a session's conversation and files back to the end of an earlier turn. */
  rollback(id: string, turnId: string): Promise<RollbackSessionResponse> {
    const { repo, projects, tokens, toolKinds } = this.deps;
    const session = repo.get(id);
    assertProjectActive(projects, session);
    return this.sessions.whileIdle(
      id,
      (busy) =>
        rollbackRefusal(session, this.provider(session), {
          ...busy,
          shared: folderBusy(repo, session),
        }),
      () =>
        rollBack(
          { repo, toolKinds, runner: this.runnerOf(id), stopped: () => tokens.revokeSession(id) },
          session,
          turnId,
        ),
    );
  }

  private runnerOf(id: string): RunnerPort {
    return runnerForSession(this.deps, id);
  }

  private provider(session: Session): ProviderInfo | undefined {
    return this.runnerOf(session.id)
      .providers()
      .find((p) => p.id === session.provider);
  }
}
