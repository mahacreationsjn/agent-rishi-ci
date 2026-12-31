import { randomUUID } from "node:crypto";
import type {
  HandoffPreviewRequest,
  HandoffPreviewResponse,
  HandoffSessionRequest,
  Project,
  ProviderInfo,
  Session,
  UserInput,
} from "@agent-rishi/contracts";
import { badRequest } from "../errors";
import type { RunnerPort } from "../runner-port";
import { freezeChecks } from "./checks";
import type { ForkStart } from "./fork";
import {
  type HandoffDeps,
  handoffFrom,
  handoffTitle,
  handoffWork,
  sourceChanged,
} from "./handoff-work";
import { inheritedStarter, STARTED_BY_USER, type StartedFrom } from "./origin";
import { planModeUnsupported, readOnlyUnsupported } from "./permissions";
import type { StoredStartMeta } from "./repo";

/**
 * A new session that continues another one from a brief, ready to be created and launched. Its
 * first message, the brief from Agent Rishi, is `meta.handoffBrief`: the launcher sends it.
 */
export interface HandoffPlan {
  session: Session;
  meta: StoredStartMeta;
  start: ForkStart;
}

/**
 * Hand `sourceId` off (§9): a new session on `req.provider` with the source's code, as a fork
 * has it, and a brief of its work as the first message instead of its conversation.
 * 1. The source's latest checkpoint, once the runner has written the one for a turn that has
 *    just ended (`checkpoint.list` `settled`).
 * 2. The brief, from the source's transcript and the utility model's summary of it, or the one
 *    the user edited (`req.brief`, made from a preview).
 * A turn that started meanwhile, even one that has already finished, would make the two
 * disagree, so that fails the handoff (409 `source_changed`) and nothing is created.
 *
 * With `req.turnId` of an earlier turn, the brief covers the work up to its end and the code is
 * its checkpoint: neither changes any more, so later turns don't affect it. The source is only
 * read. Throws `ServiceError`s.
 */
export async function planHandoff(
  deps: HandoffDeps,
  sourceId: string,
  req: HandoffSessionRequest,
  by?: StartedFrom,
): Promise<HandoffPlan> {
  const { runner } = deps;
  const from = handoffFrom(deps, sourceId, req.turnId);
  const target = targetProvider(runner, from.source, req.provider);
  if (req.brief && !from.earlier && req.briefTurns !== undefined && req.briefTurns !== from.turns) {
    throw sourceChanged("since this brief was written. Write it again.");
  }
  const work = await handoffWork(deps, from, req.note, req.brief, by?.startedBy.kind);
  const plan = handoffPlan(work.source, from.project, target, work.checkpoint, work.brief, req, by);
  if (from.earlier && plan.session.forkedFrom) {
    const { turn, turnNumber } = from.earlier;
    plan.session.forkedFrom = { ...plan.session.forkedFrom, turnId: turn.id, turnNumber };
  }
  return plan;
}

/** The brief `planHandoff` would send now, to read and edit first; creates nothing. */
export async function previewHandoff(
  deps: HandoffDeps,
  sourceId: string,
  req: HandoffPreviewRequest,
): Promise<HandoffPreviewResponse> {
  const from = handoffFrom(deps, sourceId, req.turnId);
  const { brief } = await handoffWork(deps, from, req.note);
  return { brief, turns: from.turns };
}

/**
 * The new session: the source's project, work, issue, autonomy and plan mode, started by the
 * user (or `by`, a PM) on `target`, with the model and effort asked for (else the source's on the
 * same provider, else the provider's defaults). `forkedFrom` records who started the source's
 * work when it wasn't the user (`inheritedStarter`), so the handoff is trusted no more than the
 * source. Its worktree is made like a fork's: a new branch from the source's branch with
 * `checkpoint` restored, the pull request targeting the source's base branch, and the plan kept with its start metadata until the worktree exists. No §8.4 conflict
 * check: it is a deliberate, visible continuation (`forkedFrom`, kind `handoff`).
 */
export function handoffPlan(
  source: Session,
  project: Project,
  target: ProviderInfo,
  checkpoint: number | null,
  brief: string,
  req: HandoffSessionRequest,
  by: StartedFrom = STARTED_BY_USER,
): HandoffPlan {
  const same = target.id === source.provider;
  const inherits = same && !source.connectionId;
  const now = new Date().toISOString();
  const session: Session = {
    id: randomUUID(),
    projectId: project.id,
    role: "agent",
    ...by,
    purpose: source.purpose,
    workKey: source.workKey,
    scope: source.scope,
    progress: null,
    title: req.title ?? handoffTitle(source, target.displayName),
    provider: target.id,
    // A new conversation on the picked CLI's own sign-in, never a source connection's key:
    // the dialog offers CLIs by their sign-in. A connection's model means nothing there.
    connectionId: null,
    model: req.model ?? (inherits ? source.model : null),
    effort: req.effort ?? (inherits ? source.effort : null),
    autonomy: source.autonomy,
    planMode: source.planMode ?? false,
    // Read again from the project's own folder, never the source's worktree (§9 Project checks).
    checks: freezeChecks(project.path, "agent", {
      untilPass: source.checks?.untilPass,
      maxRounds: source.checks?.maxRounds,
    }),
    status: "starting",
    cwd: project.path,
    worktreePath: null,
    branch: null,
    baseBranch: null,
    issue: source.issue,
    pr: null,
    resumeToken: null,
    // The source's checkpoint lives on its runner: the new session runs there.
    runnerId: source.runnerId,
    automationRunId: null,
    rootThreadId: null,
    forkedFrom: { sessionId: source.id, checkpoint, kind: "handoff", ...inheritedStarter(source) },
    createdAt: now,
    updatedAt: now,
    endedAt: null,
  };
  const start: ForkStart = {
    workspace: { mode: "worktree", baseRef: source.branch ?? undefined, fetch: false },
    fork: {
      baseBranch: source.baseBranch ?? project.defaultBranch ?? null,
      ...(checkpoint === null
        ? {}
        : { restoreCheckpoint: { sessionId: source.id, index: checkpoint } }),
    },
  };
  const input: UserInput = { text: brief, attachments: [], from: "agent-rishi" };
  return {
    session,
    start,
    meta: {
      workspaceMode: "worktree",
      workspaceFallback: null,
      forced: null,
      queuedBehind: [],
      forkStart: start,
      // Kept until a start delivers it, so a first start that fails doesn't lose it.
      handoffBrief: input,
    },
  };
}

/**
 * Plan a factory builder takeover of `source`'s existing worktree at a usage limit (§10.1):
 * reuses the folder, checked-out branch, `baseBranch`, and `pr` without `git worktree add`,
 * `restoreCheckpoint`, or re-running setup. Opt-in `takeOverWorktree: true` tells the launcher
 * to record `worktreePath` on the new session without affecting reviewer `existing` mode.
 */
export function factoryTakeoverPlan(
  source: Session,
  project: Project,
  target: ProviderInfo,
  brief: string,
  by: StartedFrom,
  model: string | null = null,
  pr: Session["pr"] = source.pr,
): HandoffPlan {
  if (!source.worktreePath) {
    throw badRequest("The session has no local worktree to take over", "workspace_missing");
  }
  const baseBranch = source.baseBranch ?? project.defaultBranch ?? null;
  const plan = handoffPlan(
    source,
    project,
    target,
    null,
    brief,
    { provider: target.id, model },
    by,
  );
  const start: ForkStart = {
    workspace: { mode: "existing", path: source.worktreePath },
    fork: { baseBranch, takeOverWorktree: true },
  };
  return {
    session: {
      ...plan.session,
      cwd: source.worktreePath,
      worktreePath: source.worktreePath,
      branch: source.branch,
      baseBranch,
      pr,
    },
    start,
    meta: { ...plan.meta, workspaceMode: "existing", forkStart: start },
  };
}

/**
 * The input that opens a handoff (§9) whose brief is still to be delivered: the brief alone,
 * or with the message that starts the session after its first start failed (that message's
 * attachments kept). The brief comes first, so the agent reads the context before the request.
 */
export function withHandoffBrief(brief: UserInput, input: UserInput | undefined): UserInput {
  if (!input) return brief;
  const from = input.from && input.from !== "user" ? ` (from ${input.from})` : "";
  return {
    ...input,
    text: `${brief.text}\n\n## The latest message${from}\n\n${input.text}`,
    from: "agent-rishi",
  };
}

/**
 * The provider the work continues on, as the source's runner loads it, once it can take the
 * source's permissions: read-only needs native enforcement, and a session still planning needs
 * plan mode (§11.2), so neither is quietly dropped.
 */
export function targetProvider(runner: RunnerPort, source: Session, id: string): ProviderInfo {
  const target = runner.providers().find((p) => p.id === id);
  if (!target) throw badRequest(`Provider ${id} is not available`, "unknown_provider");
  const readOnly = readOnlyUnsupported("agent", source.autonomy, target);
  if (readOnly) {
    throw badRequest(
      `${readOnly}. Change this session's permissions first.`,
      "read_only_unsupported",
    );
  }
  if (source.planMode && planModeUnsupported("agent", target)) {
    throw badRequest(
      `${target.displayName} has no plan mode, and this session is still planning. Approve or leave its plan first.`,
      "plan_mode_unsupported",
    );
  }
  return target;
}
