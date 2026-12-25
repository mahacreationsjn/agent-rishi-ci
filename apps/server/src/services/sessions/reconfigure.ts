import type { AutonomyLevel, Session, UpdateSessionRequest } from "@agent-rishi/contracts";
import { conflict } from "../errors";
import { type RunnerPort, runnerErrorCode } from "../runner-port";
import { withLoopSetting } from "./checks";
import { isTransientRunnerError } from "./outbox-holds";
import type { SessionRepo, StoredStartMeta } from "./repo";

/**
 * Settings waiting for the runner: model/effort for the session's next turn, and an autonomy
 * or plan mode change the runner could not take when it was made.
 */
export type PendingConfig = {
  model?: string | null;
  effort?: Session["effort"];
  autonomy?: AutonomyLevel;
  planMode?: boolean;
};

/** The settings pushed to the live provider session at once. */
type LiveConfig = Pick<PendingConfig, "autonomy" | "planMode">;

type MetaWithPending = StoredStartMeta & {
  pendingConfig?: PendingConfig;
  /**
   * The model the runner's session is on while a model change waits (`pendingConfig.model`):
   * what a steer or a compaction would still use. Kept apart from `pendingConfig`, which is
   * sent to the runner as it is.
   */
  hostedModel?: string | null;
};

/**
 * The model the runner's session is on now: the one it had before a model change still
 * waiting to be applied, else the session's own (`docs/foundation.md` §5).
 */
export function hostedModel(repo: SessionRepo, session: Session): string | null {
  const meta = repo.find(session.id)?.startMeta as MetaWithPending | null | undefined;
  return meta && meta.hostedModel !== undefined ? meta.hostedModel : session.model;
}

/** Forget the waiting change's old model: the runner's session is on the session's model now. */
export function clearHostedModel(repo: SessionRepo, id: string): void {
  const meta = repo.find(id)?.startMeta as MetaWithPending | null | undefined;
  if (!meta || meta.hostedModel === undefined) return;
  repo.setStartMeta(id, (m) => {
    const { hostedModel: _done, ...rest } = (m ?? fallbackMeta()) as MetaWithPending;
    return rest;
  });
}

/** How long `PATCH` waits for the runner to take an autonomy or plan mode change. */
const LIVE_TIMEOUT_MS = 10_000;

function fallbackMeta(): StoredStartMeta {
  return { workspaceMode: "worktree", workspaceFallback: null, forced: null, queuedBehind: [] };
}

/** Merge `change` into the pending config (keys set to undefined are removed). */
function setPending(repo: SessionRepo, id: string, change: Partial<PendingConfig>): void {
  repo.setStartMeta(id, (m) => {
    const { pendingConfig, ...meta } = (m ?? fallbackMeta()) as MetaWithPending;
    const next: Record<string, unknown> = { ...pendingConfig, ...change };
    for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
    return (
      Object.keys(next).length > 0 ? { ...meta, pendingConfig: next } : meta
    ) as StoredStartMeta;
  });
}

/**
 * `PATCH /api/sessions/:id`: update model, effort, autonomy, plan mode, the checks loop or
 * title. Every change
 * is saved on the session (`session.updated`), so it survives a restart and later starts and
 * resumes use it.
 * - Model and effort are remembered as pending and applied right before the next turn
 *   (`applyPendingConfig`), so a running turn keeps its settings.
 * - Autonomy and plan mode are pushed to the live provider session at once: from the next
 *   tool call where the provider supports it, otherwise from the next turn. If the runner
 *   cannot take them now, they are retried before the next turn.
 */
export async function updateSession(
  repo: SessionRepo,
  runner: RunnerPort,
  id: string,
  req: UpdateSessionRequest,
): Promise<Session> {
  const change: PendingConfig = {};
  if (req.model !== undefined) change.model = req.model;
  if (req.effort !== undefined) change.effort = req.effort;
  if (change.model !== undefined) {
    // The first change of model since the last one applied: remember what the runner is on.
    const before = repo.get(id);
    const meta = repo.find(id)?.startMeta as MetaWithPending | null | undefined;
    if (meta?.hostedModel === undefined && before.model !== change.model) {
      repo.setStartMeta(id, (m) => ({ ...(m ?? fallbackMeta()), hostedModel: before.model }));
    }
  }
  const session = repo.update(id, (s) => ({
    ...s,
    ...(change.model !== undefined ? { model: change.model } : {}),
    ...(change.effort !== undefined ? { effort: change.effort } : {}),
    ...(req.autonomy !== undefined ? { autonomy: req.autonomy } : {}),
    ...(req.planMode !== undefined ? { planMode: req.planMode } : {}),
    // The loop setting only: the frozen commands never change (§9 Project checks).
    ...((req.untilChecksPass !== undefined || req.checkRounds !== undefined) && s.checks
      ? { checks: withLoopSetting(s.checks, req) }
      : {}),
    ...(req.title !== undefined ? { title: req.title } : {}),
  }));
  if (Object.keys(change).length > 0) setPending(repo, id, change);
  const live: LiveConfig = {};
  if (req.autonomy !== undefined) live.autonomy = session.autonomy;
  if (req.planMode !== undefined) live.planMode = session.planMode ?? false;
  if (Object.keys(live).length > 0) await applyLive(repo, runner, session.id, live);
  return session;
}

/**
 * Tell the runner about the session's autonomy and/or plan mode. When the runner does not
 * host the session, or cannot be reached, the change stays pending; a later start or resume
 * reads it from the session anyway.
 */
async function applyLive(repo: SessionRepo, runner: RunnerPort, id: string, live: LiveConfig) {
  try {
    await runner.request({ name: "session.configure", sessionId: id, ...live }, LIVE_TIMEOUT_MS);
    // A later change is still on its way, and settles what it changed itself.
    const now = levelsOf(repo.get(id), live);
    const same = Object.entries(live).filter(([key, v]) => now[key as keyof LiveConfig] === v);
    setPending(repo, id, Object.fromEntries(same.map(([key]) => [key, undefined])));
  } catch {
    // What the session is set to by now, which a later change may have made another than `live`.
    setPending(repo, id, levelsOf(repo.get(id), live));
  }
}

/** The session's own values of the settings `live` names. */
const levelsOf = ({ autonomy, planMode }: Session, live: LiveConfig): LiveConfig => ({
  ...(live.autonomy !== undefined ? { autonomy } : {}),
  ...(live.planMode !== undefined ? { planMode: planMode ?? false } : {}),
});

/** Drop the waiting settings `sent` named, unless they were changed again meanwhile. */
function settled(repo: SessionRepo, id: string, sent: PendingConfig): void {
  repo.setStartMeta(id, (m) => {
    const { pendingConfig, ...meta } = (m ?? fallbackMeta()) as MetaWithPending;
    const left = Object.fromEntries(
      Object.entries(pendingConfig ?? {}).filter(
        ([key, value]) => !(key in sent) || sent[key as keyof PendingConfig] !== value,
      ),
    );
    if ("model" in sent && !("model" in left)) delete (meta as MetaWithPending).hostedModel;
    return (
      Object.keys(left).length > 0 ? { ...meta, pendingConfig: left } : meta
    ) as StoredStartMeta;
  });
}

function pendingOf(repo: SessionRepo, id: string): PendingConfig {
  return (repo.find(id)?.startMeta as MetaWithPending | null | undefined)?.pendingConfig ?? {};
}

/** Close the provider's process, keeping the session: its next message opens it again. */
export async function closeHosted(runner: RunnerPort, id: string): Promise<void> {
  try {
    await runner.request({ name: "session.stop", sessionId: id, resumable: true }, 15_000);
  } catch (error) {
    if (runnerErrorCode(error) !== "unknown_session") throw error;
  }
}

/**
 * Apply pending settings on the runner before the next turn. When the runner no longer hosts
 * the session, the resume that follows opens it with the new settings anyway. The permission
 * level and plan mode always hold for that turn: a process that can't take them is closed, and the
 * message opens a new one with them; when even that fails, this throws and no turn starts. For the
 * model and effort it returns a warning instead (they apply on the next resume).
 */
export async function applyPendingConfig(
  repo: SessionRepo,
  runner: RunnerPort,
  session: Session,
): Promise<string | undefined> {
  await applyPermissions(repo, runner, session.id);
  const { model, effort } = pendingOf(repo, session.id);
  if (model === undefined && effort === undefined) return undefined;
  const sent: PendingConfig = {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
  try {
    await runner.request({ name: "session.configure", sessionId: session.id, ...sent });
  } catch (error) {
    const code = runnerErrorCode(error);
    if (code !== "unknown_session") {
      return `Session settings not applied live (${code ?? "error"}); they apply when the session is resumed.`;
    }
  }
  settled(repo, session.id, sent);
  return undefined;
}

/** Give the runner the permission level and plan mode the session has now, until they agree. */
async function applyPermissions(repo: SessionRepo, runner: RunnerPort, id: string): Promise<void> {
  for (let tries = 0; tries < 5; tries++) {
    const waiting = pendingOf(repo, id);
    const now = repo.get(id);
    const live: LiveConfig = {
      ...(waiting.autonomy !== undefined ? { autonomy: now.autonomy } : {}),
      ...(waiting.planMode !== undefined ? { planMode: now.planMode ?? false } : {}),
    };
    if (Object.keys(live).length === 0) return;
    try {
      await runner.request({ name: "session.configure", sessionId: id, ...live });
    } catch (error) {
      if (runnerErrorCode(error) !== "unknown_session") {
        if (isTransientRunnerError(error)) throw error;
        await closeHosted(runner, id);
      }
    }
    // What was waiting may be older than what was sent.
    const sent = { ...waiting, ...live };
    if (now.autonomy === repo.get(id).autonomy && now.planMode === repo.get(id).planMode) {
      setPending(repo, id, Object.fromEntries(Object.keys(live).map((key) => [key, undefined])));
      return;
    }
    settled(repo, id, sent);
  }
  throw conflict(
    "The session's permissions kept changing while the message was sent. Send it again.",
    "permissions_changing",
  );
}
