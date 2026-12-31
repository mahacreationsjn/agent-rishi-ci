import {
  type PmModelChoice,
  type Project,
  type ProviderStatus,
  type Session,
  type StartSessionRequest,
  signInSource,
} from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import type { RunnerPort } from "../runner-port";
import type { SessionRepo } from "./repo";

/**
 * Which CLI an agent runs on when its project's sessions run on a WSL or SSH target
 * (`docs/remote-runners.md` §8.1). Settings name one from what this computer has; the target is
 * another machine, with its own CLIs and sign-ins. So the target is asked before the session
 * first opens, and an agent that left the choice to settings goes to a CLI that is ready there.
 */

const DETECT_TIMEOUT_MS = 60_000;
/** A Windows drive as WSL sees it: hidden in the agent sandbox. */
const WINDOWS_DRIVE = /^\/mnt\/[a-z]\//;

export interface TargetCliDeps {
  repo: Pick<SessionRepo, "find" | "turnCount" | "update" | "setStartMeta">;
  /** What the owner allows an agent of the session's project, best first; none: it stays. */
  agentChoices?: (session: Session) => readonly PmModelChoice[];
  log?: (message: string) => void;
}

/** Whether a start leaves its CLI to settings or to the project's policy, so it may move. */
export function cliFromSettings(
  req: Pick<StartSessionRequest, "role" | "projectId" | "provider" | "model" | "connectionId">,
  start?: { team?: unknown; factoryAdmission?: boolean; pmPolicyFallback?: boolean },
): boolean {
  if (req.role !== "agent" || !req.projectId || start?.team || start?.factoryAdmission)
    return false;
  if (start?.pmPolicyFallback) return true;
  const named = req.provider && req.provider !== "auto";
  return !named && !req.connectionId && req.model === undefined;
}

/**
 * Why a CLI can't run on the target, from the target's own detection; null when it can, or when
 * that isn't known (a check that failed for a moment), and the start then finds out.
 */
export function problemThere(status: ProviderStatus, sandboxed: boolean): string | null {
  const issue = status.issues.find(
    (i) =>
      ["not_installed", "broken_install", "not_logged_in"].includes(i.code) ||
      (i.code === "version_unsupported" && i.minVersion) ||
      // With a fix, it is about the copy: a Windows one that WSL finds on its PATH.
      (i.code === "detect_failed" && i.fix),
  );
  if (issue) return issue.message.replace(/\.$/, "");
  if (!status.installed) return "It isn't installed there";
  if (status.loggedIn === false) return "It isn't signed in there";
  if (sandboxed && WINDOWS_DRIVE.test(status.executablePath ?? "")) {
    return `${status.executablePath} is a Windows copy, which the agent sandbox hides`;
  }
  return null;
}

/** The session as it should open on its target: on the CLI it has, or moved to one ready there. */
export async function cliThere(
  deps: TargetCliDeps,
  runner: RunnerPort,
  session: Session,
  project: Project | null,
): Promise<Session> {
  const backend = runner.remote?.().backend;
  if (backend !== "wsl" && backend !== "ssh") return session;
  if (!deps.repo.find(session.id)?.startMeta?.cliFromSettings) return session;
  if (session.connectionId || session.team || session.resumeToken) return session;
  if (deps.repo.turnCount(session.id) > 0) return session;
  let statuses: ProviderStatus[];
  try {
    const command = { name: "provider.detect", refreshModels: false } as const;
    statuses = (await runner.request(command, DETECT_TIMEOUT_MS)).statuses;
  } catch (error) {
    deps.log?.(`session ${session.id}: the target's CLIs aren't known: ${errorMessage(error)}`);
    return session;
  }
  const sandboxed = project?.sandboxAgents === true;
  const now = statuses.find((s) => s.providerId === session.provider);
  const problem = now && problemThere(now, sandboxed);
  if (!problem) return session;
  const ready = new Set(
    statuses
      .filter((s) => s.loggedIn === true && problemThere(s, sandboxed) === null)
      .map((s) => s.providerId),
  );
  const choices = deps.agentChoices?.(session) ?? [];
  const listed = choices.some((c) => c.inRouting);
  const next = choices.find(
    (c) =>
      c.kind === "sign-in" &&
      c.allowedByPolicy &&
      c.available &&
      (!listed || c.inRouting) &&
      ready.has(c.provider),
  );
  if (!next) return session;
  const latest = deps.repo.find(session.id)?.session;
  if (!latest || latest.status === "stopped" || latest.status === "completed") return session;
  const label = (id: string) =>
    `${runner.providers().find((p) => p.id === id)?.displayName ?? id} sign-in`;
  const { provider, model } = next;
  deps.repo.setStartMeta(session.id, (m) => ({
    ...(m ?? {
      workspaceMode: "worktree",
      workspaceFallback: null,
      forced: null,
      queuedBehind: [],
    }),
    routing: {
      role: "agent",
      chosen: { source: signInSource(provider), model, label: label(provider) },
      skipped: [
        ...(m?.routing?.skipped ?? []),
        {
          choice: { source: signInSource(session.provider), model: session.model },
          label: label(session.provider),
          reason: "not_ready",
          detail: problem,
          until: null,
        },
      ],
    },
  }));
  return deps.repo.update(session.id, (s) => ({ ...s, provider, model, effort: null }));
}
