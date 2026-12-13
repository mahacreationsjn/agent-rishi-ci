import { randomUUID } from "node:crypto";
import {
  CONTEXT_CHECKPOINT_DEFAULT_RATIO,
  CONTEXT_HANDOFF_FORCE_RATIO,
  type ContextCheckpointDecision,
  type ContextCheckpointSnapshot,
} from "@agent-rishi/contracts";
import { notFound } from "../errors";
import { buildShortTermHandoff, type ShortTermHandoffDeps } from "./short-term-handoff";

/**
 * Phase M6 proactive context checkpointing & auto-compaction guard.
 * When a long-running session approaches context limits (~72%), takes a deterministic
 * `buildShortTermHandoff` snapshot (changed files, last check, pending step) and triggers safe
 * compaction or clean handoff without ever mutating approvals, budgets, GitHub, or security.
 */

export interface EvaluateContextInput {
  contextTokens: number;
  contextWindow: number;
  thresholdRatio?: number;
  supportsCompact?: boolean;
}

export function evaluateContextThreshold(input: EvaluateContextInput): ContextCheckpointDecision {
  const thresholdRatio = input.thresholdRatio ?? CONTEXT_CHECKPOINT_DEFAULT_RATIO;
  const contextTokens = Math.max(0, Math.round(input.contextTokens));
  const contextWindow = Math.max(0, Math.round(input.contextWindow));
  if (contextWindow <= 0) {
    return {
      shouldCheckpoint: false,
      reason: "Context window size is unknown; skipping proactive checkpoint.",
      contextTokens,
      contextWindow,
      utilizationRatio: 0,
      thresholdRatio,
      recommendedAction: "none",
    };
  }
  const utilizationRatio = Math.round((contextTokens / contextWindow) * 10_000) / 10_000;
  if (utilizationRatio < thresholdRatio) {
    return {
      shouldCheckpoint: false,
      reason: `Context usage (${Math.round(utilizationRatio * 100)}%) is below threshold (${Math.round(thresholdRatio * 100)}%).`,
      contextTokens,
      contextWindow,
      utilizationRatio,
      thresholdRatio,
      recommendedAction: "none",
    };
  }

  const useHandoff =
    utilizationRatio >= CONTEXT_HANDOFF_FORCE_RATIO || input.supportsCompact === false;
  const recommendedAction = useHandoff ? "handoff" : "compact";
  return {
    shouldCheckpoint: true,
    reason: `Context usage (${Math.round(utilizationRatio * 100)}%) reached threshold (${Math.round(thresholdRatio * 100)}%); recommending ${recommendedAction}.`,
    contextTokens,
    contextWindow,
    utilizationRatio,
    thresholdRatio,
    recommendedAction,
  };
}

export interface CreateCheckpointInput {
  projectId: string;
  sessionId: string;
  contextTokens: number;
  contextWindow: number;
  thresholdRatio?: number;
  supportsCompact?: boolean;
  pendingStep?: string | null;
  factoryItemId?: string;
}

/**
 * Build a restart-durable `ContextCheckpointSnapshot` backed by `buildShortTermHandoff`.
 */
export function createContextCheckpoint(
  deps: ShortTermHandoffDeps,
  input: CreateCheckpointInput,
): { decision: ContextCheckpointDecision; snapshot: ContextCheckpointSnapshot | null } {
  const decision = evaluateContextThreshold(input);
  if (!decision.shouldCheckpoint || decision.recommendedAction === "none") {
    return { decision, snapshot: null };
  }

  const found = deps.repo.find(input.sessionId);
  if (!found || found.session.projectId !== input.projectId) {
    throw notFound(`Session ${input.sessionId} not found`, "session_not_found");
  }
  const session = found.session;
  const changedFiles = [
    ...new Set(deps.repo.fileEdits(session.id).flatMap((e) => e.changes.map((c) => c.path))),
  ];
  const lastTestCommand = session.checks?.commands.at(-1)?.command ?? null;
  const pendingStep = input.pendingStep ?? null;

  const taskSummary = pendingStep
    ? `Resume ${session.workKey ?? session.id}: ${pendingStep}`
    : `Resume ${session.workKey ?? session.id} cleanly from context checkpoint`;

  const handoff = buildShortTermHandoff(deps, {
    projectId: input.projectId,
    tier: "short-term",
    task: taskSummary,
    sourceSessionId: session.id,
    workKey: session.workKey ?? undefined,
    factoryItemId: input.factoryItemId,
  });

  const snapshot: ContextCheckpointSnapshot = {
    id: randomUUID(),
    projectId: input.projectId,
    sessionId: session.id,
    workKey: session.workKey ?? `session:${session.id}`,
    createdAt: new Date().toISOString(),
    utilizationRatio: decision.utilizationRatio,
    contextTokens: decision.contextTokens,
    contextWindow: decision.contextWindow,
    recommendedAction: decision.recommendedAction,
    changedFiles,
    lastTestCommand,
    pendingStep,
    handoffBrief: handoff.brief,
    metrics: handoff.metrics,
    refs: handoff.refs,
    immutable: {
      ownerApprovalsLocked: true,
      budgetLedgerLocked: true,
      githubStateLocked: true,
      securityPoliciesLocked: true,
    },
  };

  return { decision, snapshot };
}

/**
 * Check context threshold, take a deterministic snapshot, and invoke safe compaction when supported.
 */
export async function applyProactiveCheckpoint(
  deps: ShortTermHandoffDeps,
  input: CreateCheckpointInput,
  compactSession?: (
    sessionId: string,
  ) => Promise<"compacting" | "compacted" | "held" | "unavailable">,
): Promise<{
  decision: ContextCheckpointDecision;
  snapshot: ContextCheckpointSnapshot | null;
  compactionStatus: "not_needed" | "compacting" | "compacted" | "fallback_handoff";
}> {
  const { decision, snapshot } = createContextCheckpoint(deps, input);
  if (!snapshot) {
    return { decision, snapshot: null, compactionStatus: "not_needed" };
  }
  if (decision.recommendedAction === "compact" && compactSession) {
    try {
      const res = await compactSession(input.sessionId);
      if (res === "compacting" || res === "compacted") {
        return { decision, snapshot, compactionStatus: res };
      }
    } catch {
      // Fall back cleanly to snapshot handoff when compaction cannot run now.
    }
  }
  return { decision, snapshot, compactionStatus: "fallback_handoff" };
}
