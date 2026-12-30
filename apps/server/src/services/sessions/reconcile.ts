import type { ErrorInfo } from "@agent-rishi/contracts";
import type { RunnerPort } from "../runner-port";
import type { Outbox } from "./outbox";
import type { DispatchedOperation, SessionRepo, StoredStartMeta } from "./repo";

/** What the "Why is this waiting?" view says of a start whose outcome a restart lost. */
export const UNCERTAIN_START = {
  blocker: "Agent Rishi restarted while this was starting, and can't tell whether it ran",
  clearedBy: "You: send it a message to carry on, or stop it",
  autoResumes: false,
  actionRequired: true,
};

export interface ReconcileDeps {
  repo: SessionRepo;
  outbox: Outbox;
  log?: (message: string) => void;
}

export type ReconcileOutcome =
  | { resolved: false }
  | { resolved: true; outcome: "running" }
  | { resolved: true; outcome: "succeeded"; resumeToken?: string | null }
  | { resolved: true; outcome: "failed"; error?: ErrorInfo }
  | { resolved: true; outcome: "not_run" }
  /** Only an opening was lost, with nothing to send: the session waits for its next message. */
  | { resolved: true; outcome: "reopens" }
  | { resolved: true; outcome: "uncertain" };

const DEFAULT_META: StoredStartMeta = {
  workspaceMode: "worktree",
  workspaceFallback: null,
  forced: null,
  queuedBehind: [],
};

/** Record an operation right before sending its command to the runner (§8, F10b). */
export function recordDispatched(
  repo: Pick<SessionRepo, "find" | "setStartMeta">,
  sessionId: string,
  op: DispatchedOperation,
): void {
  if (!repo.find(sessionId)) return;
  repo.setStartMeta(sessionId, (m) => ({ ...(m ?? DEFAULT_META), dispatched: op }));
}

/** Clear `dispatched` when it matches `operationId` (or unconditionally when omitted). */
export function clearDispatched(
  repo: Pick<SessionRepo, "find" | "setStartMeta">,
  sessionId: string,
  operationId?: string,
): void {
  const meta = repo.find(sessionId)?.startMeta;
  if (!meta?.dispatched) return;
  if (operationId && meta.dispatched.operationId !== operationId) return;
  repo.setStartMeta(sessionId, (m) => ({ ...(m ?? DEFAULT_META), dispatched: null }));
}

/**
 * Ask the runner for an in-flight operation's receipt (`operation.status`) after a lost reply
 * or reconnect, and settle or mark `uncertain` when the journal can't tell (§8, F10b).
 */
export async function reconcileOperation(
  deps: ReconcileDeps,
  sessionId: string,
  runner: RunnerPort,
): Promise<ReconcileOutcome> {
  const found = deps.repo.find(sessionId);
  const d = found?.startMeta?.dispatched;
  if (!found || !d) return { resolved: false };

  let status: {
    found?: boolean;
    instanceId?: string | null;
    state?: "running" | "succeeded" | "failed";
    resumeToken?: string | null;
    error?: ErrorInfo;
  };
  try {
    status = await runner.request({ name: "operation.status", operationId: d.operationId }, 10_000);
  } catch {
    return { resolved: false };
  }

  // Runners (or test doubles) that don't implement `operation.status` fall back to caller retry.
  if (typeof status?.found !== "boolean") {
    return { resolved: false };
  }

  if (status.found) {
    if (status.state === "running") {
      if (d.messageId) {
        settleSucceeded(deps, sessionId, d);
        clearDispatched(deps.repo, sessionId, d.operationId);
      }
      return { resolved: true, outcome: "running" };
    }
    if (status.state === "succeeded") {
      settleSucceeded(deps, sessionId, d, status.resumeToken);
      clearDispatched(deps.repo, sessionId, d.operationId);
      return { resolved: true, outcome: "succeeded", resumeToken: status.resumeToken };
    }
    clearDispatched(deps.repo, sessionId, d.operationId);
    return { resolved: true, outcome: "failed", error: status.error };
  }

  // Runner kept running and has no receipt: the command never reached the provider.
  if (d.runnerInstanceId && status.instanceId === d.runnerInstanceId) {
    clearDispatched(deps.repo, sessionId, d.operationId);
    return { resolved: true, outcome: "not_run" };
  }

  // Runner restarted (or instance unknown): judge by the replayed journal.
  if (journalShowsRan(deps, sessionId, d)) {
    settleSucceeded(deps, sessionId, d);
    clearDispatched(deps.repo, sessionId, d.operationId);
    return { resolved: true, outcome: "succeeded" };
  }

  // An opening that carried no message: the old runner took the agent with it, and opening the
  // session again can't send anything twice.
  if (d.kind === "start" && !d.hasInput && !d.messageId) {
    awaitNextMessage(deps.repo, sessionId);
    clearDispatched(deps.repo, sessionId, d.operationId);
    return { resolved: true, outcome: "reopens" };
  }

  // Journal couldn't tell: keep pending as uncertain, never send twice on its own.
  markUncertain(deps, sessionId, d);
  clearDispatched(deps.repo, sessionId, d.operationId);
  return { resolved: true, outcome: "uncertain" };
}

/**
 * Take a session out of a start nothing goes on with: idle, it is opened again by its next
 * message, in the workspace it asked for.
 */
export function awaitNextMessage(
  repo: Pick<SessionRepo, "setStartMeta" | "update">,
  sessionId: string,
): void {
  repo.setStartMeta(sessionId, (m) => ({
    ...(m ?? DEFAULT_META),
    queuedBehind: [],
    pending: null,
  }));
  repo.update(sessionId, (s) =>
    s.status === "starting" || s.status === "queued" ? { ...s, status: "idle" } : s,
  );
}

function journalShowsRan(deps: ReconcileDeps, sessionId: string, d: DispatchedOperation): boolean {
  const current = deps.repo.find(sessionId)?.session;
  if (!current) return false;
  if (d.kind === "message" || d.messageId) {
    if (d.messageId && deps.outbox.dequeuedReason(sessionId, d.messageId) === "sent") return true;
    return deps.repo.turnCount(sessionId) > d.turnsBefore;
  }
  if (d.kind === "compact") {
    return deps.repo.turnCount(sessionId) > d.turnsBefore;
  }
  if (d.kind === "start") {
    if (deps.repo.turnCount(sessionId) > d.turnsBefore) return true;
    if (d.hasInput) return false;
    if (!d.hadResumeToken && current.resumeToken) return true;
    return (
      current.status === "idle" || current.status === "running" || current.status === "waiting"
    );
  }
  return false;
}

function settleSucceeded(
  deps: ReconcileDeps,
  sessionId: string,
  d: DispatchedOperation,
  resumeToken?: string | null,
): void {
  if (d.messageId) {
    const queued = deps.outbox.get(sessionId, d.messageId);
    if (queued) deps.outbox.remove(queued, "sent");
    if (d.kind === "start" && resumeToken) {
      deps.repo.update(sessionId, (session) => ({ ...session, resumeToken }));
    }
    return;
  }
  if (d.kind === "start") {
    deps.repo.setStartMeta(sessionId, (m) => ({ ...(m ?? DEFAULT_META), pending: null }));
    deps.repo.update(sessionId, (s) => ({
      ...s,
      ...(resumeToken !== undefined && !s.resumeToken ? { resumeToken } : {}),
      status: s.status === "queued" || s.status === "starting" ? "idle" : s.status,
    }));
  }
}

function markUncertain(deps: ReconcileDeps, sessionId: string, d: DispatchedOperation): void {
  deps.log?.(`operation ${d.operationId} on session ${sessionId}: couldn't tell whether it ran`);
  if (d.messageId) {
    deps.outbox.setHold(sessionId, d.messageId, { uncertain: true, heldBy: null });
    // Restore status if it was optimistically flipped to running without a turn.
    const restore = d.previousStatus ?? "idle";
    deps.repo.update(sessionId, (s) => (s.status === "running" ? { ...s, status: restore } : s));
    return;
  }
  if (d.kind === "start") {
    deps.repo.setStartMeta(sessionId, (m) => {
      const base = m ?? DEFAULT_META;
      const pending = base.pending ?? { workspace: { mode: base.workspaceMode } };
      return {
        ...base,
        pending: { ...pending, uncertain: true, heldBy: undefined },
      };
    });
    deps.repo.update(sessionId, (s) =>
      s.status === "starting" || s.status === "failed" ? { ...s, status: "queued" } : s,
    );
  }
}
