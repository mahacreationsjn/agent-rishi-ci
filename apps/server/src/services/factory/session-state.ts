import {
  type FactoryItem,
  isActiveSession,
  type Session,
  type StartSessionRequest,
  type StartSessionRequestInit,
  type UserInput,
} from "@agent-rishi/contracts";
import type { RunnerPort } from "../runner-port";
import type { SessionRepo } from "../sessions/repo";
import type { AgentChoice } from "./agent-choice";
import {
  type BriefLessons,
  builderPrompt,
  type CommandEnv,
  commandEnvOf,
  docsAccessOf,
  reviewerPrompt,
} from "./prompts";

/** Whether a session is busy with a turn (or about to start one). */
export function isBusy(s: Session): boolean {
  return isActiveSession(s);
}

/**
 * Whether the session never ran a turn: its start failed before the provider saw its first input
 * (the runner left `session.start` unanswered, the workspace was never prepared, or the provider
 * refused to open it). A builder's brief is only that input, so such a builder has nothing to
 * carry on and nothing that ties its work to its provider (`recover.ts`, `provider-wait.ts`).
 */
export function neverRanTurn(repo: Pick<SessionRepo, "turnCount">, s: Session): boolean {
  return repo.turnCount(s.id) === 0;
}

/**
 * Workspace and local base branch for a reviewer session: a fresh worktree on `pr.headSha` when
 * given, else the builder's worktree if it has not been removed.
 */
export function reviewWorkspace(
  repo: Pick<SessionRepo, "find">,
  item: Pick<FactoryItem, "builderSessionId">,
  pr: { headSha: string; baseBranch: string } | null,
): { workspace: StartSessionRequest["workspace"]; localBase: string | null } {
  if (pr) {
    return {
      workspace: {
        mode: "worktree",
        detachedCommit: pr.headSha,
        baseRef: pr.headSha,
        fetch: true,
      },
      localBase: `origin/${pr.baseBranch}`,
    };
  }
  const builder = item.builderSessionId ? repo.find(item.builderSessionId)?.session : undefined;
  const worktree = builder && !builder.worktreeRemovedAt ? builder.worktreePath : null;
  if (worktree) {
    return {
      workspace: { mode: "existing", path: worktree },
      localBase: builder?.baseBranch ?? "main",
    };
  }
  return { workspace: { mode: "worktree" }, localBase: null };
}

/** A brief or follow-up from the factory loop (shown as a Markdown card headed "Factory"). */
export const brief = (text: string): UserInput => ({ text, attachments: [], from: "factory" });

/** A start request's provider and model: a model only when one is chosen. */
export const on = (agent: AgentChoice): Pick<StartSessionRequestInit, "provider" | "model"> => ({
  provider: agent.provider,
  ...(agent.model ? { model: agent.model } : {}),
});

/** Shell and sandbox-network facts for `provider` on the connected runner, or null when unknown. */
export function runnerCommandEnv(runner: RunnerPort, id: string): CommandEnv | null {
  return commandEnvOf(
    runner.providers().find((p) => p.id === id)?.capabilities,
    runner.platform?.(),
  );
}

/** Build a factory builder's brief with the provider's docs and shell capabilities. */
export function builderInput(
  runner: RunnerPort,
  item: FactoryItem,
  vision: string,
  provider: string,
  lessons: BriefLessons,
  relatedTests = true,
): UserInput {
  const caps = runner.providers().find((p) => p.id === provider)?.capabilities;
  return brief(
    builderPrompt(
      item,
      vision,
      lessons,
      undefined,
      docsAccessOf(caps),
      commandEnvOf(caps, runner.platform?.()),
      relatedTests,
    ),
  );
}

/** Build a factory reviewer's brief with the provider's docs and shell capabilities. */
export function reviewerInput(
  runner: RunnerPort,
  item: FactoryItem,
  vision: string,
  provider: string,
  opts: {
    note: string | null;
    localBase: string | null;
    autoMerge: boolean;
    lessons: BriefLessons;
    staticQuality: string;
  },
): UserInput {
  const caps = runner.providers().find((p) => p.id === provider)?.capabilities;
  return brief(
    reviewerPrompt(
      item,
      vision,
      opts.note,
      opts.localBase,
      opts.autoMerge,
      opts.lessons,
      opts.staticQuality,
      undefined,
      docsAccessOf(caps),
      undefined,
      commandEnvOf(caps, runner.platform?.()),
    ),
  );
}
