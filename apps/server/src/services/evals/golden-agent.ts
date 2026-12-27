import {
  CreateProjectResponse,
  ErrorInfo,
  type GoldenTaskTokens,
  type ReasoningEffort,
  type RuntimeResponse,
  SessionDetail,
  StartSessionResponse,
} from "@agent-rishi/contracts";
import { z } from "zod";
import { findPrice, priceTokens } from "../usage/prices";
import type { GoldenCandidateExecution, GoldenTaskExecutor } from "./golden-runner";

/**
 * A golden task done by an agent session of a running Agent Rishi server (docs/evals.md): the
 * snapshot becomes a project, the task's prompt the first message, at the Full level, in the
 * snapshot itself. Nobody is there to answer what it asks: an approval is refused, and a question
 * is given back for it to decide, as in an unattended project.
 */

export type GoldenApi = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ status: number; body: unknown }>;

export interface GoldenAgent {
  provider: string;
  model?: string;
  effort?: ReasoningEffort;
}

/** The part of a snapshot that says what a session waits for. */
const OpenItems = z.object({
  items: z.array(
    z.object({
      item: z.object({
        kind: z.string(),
        status: z.string(),
        requestId: z.string().optional(),
        questions: z.array(z.object({ id: z.string() })).optional(),
      }),
    }),
  ),
});

/** How the latest turns of a session ended. */
const Turns = z.object({
  turns: z.array(z.object({ status: z.string(), error: ErrorInfo.nullish() })).default([]),
});

const FINISHED = new Set(["idle", "completed", "failed", "stopped", "interrupted"]);
const DEFAULT_TIMEOUT_MS = 45 * 60_000;
/** How long a stopped session has to say what it spent: the machine may still be catching up. */
const SETTLE_MS = 5 * 60_000;
const NOT_APPROVED =
  "Not approved: nobody is there to approve it. Don't try the same thing again; find a way that needs no approval.";
const DECIDE = "Nobody is there to answer. Decide yourself and carry on.";

export function sessionExecutor(
  api: GoldenApi,
  agent: GoldenAgent,
  opts: { timeoutMs?: number; pollMs?: number; settleMs?: number } = {},
): GoldenTaskExecutor {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await api(method, path, body);
    if (res.status >= 400) {
      const why = (res.body as { error?: { message?: string } }).error?.message;
      throw new Error(`${method} ${path}: ${why ?? `HTTP ${res.status}`}`);
    }
    return res.body;
  };

  /**
   * Read the session, trying again until `until`: on a machine short of memory a request can
   * fail while the agent works on, and its run would be lost with what it cost.
   */
  const read = async (id: string, until: number): Promise<SessionDetail> => {
    for (;;) {
      try {
        return SessionDetail.parse(await call("GET", `/sessions/${id}`));
      } catch (error) {
        if (!(error instanceof TypeError) || Date.now() > until) throw error;
        await new Promise((r) => setTimeout(r, opts.pollMs ?? 1_000));
      }
    }
  };

  /** Answer what the session waits for, each request once. */
  const answer = async (id: string, answered: Set<string>) => {
    const { items } = OpenItems.parse(await call("GET", `/sessions/${id}/snapshot?turns=1`));
    for (const { item } of items) {
      if (!item.requestId || item.status !== "in_progress" || answered.has(item.requestId)) {
        continue;
      }
      const response: RuntimeResponse =
        item.kind === "user_question"
          ? {
              kind: "answer",
              answers: Object.fromEntries((item.questions ?? []).map((q) => [q.id, [DECIDE]])),
            }
          : { kind: "approval", decision: "deny", message: NOT_APPROVED, decidedBy: "policy" };
      await call("POST", `/sessions/${id}/respond`, { requestId: item.requestId, response });
      answered.add(item.requestId);
    }
  };

  /** Set when the provider ended the session's last turn: a usage limit, or an API that failed. */
  const brokenOff = async (id: string): Promise<GoldenCandidateExecution["brokenOff"]> => {
    const { turns } = Turns.parse(await call("GET", `/sessions/${id}/snapshot?turns=1`));
    const { status, error } = turns.at(-1) ?? {};
    if (status !== "failed" || !["usage_limit", "transient"].includes(error?.kind ?? "")) return;
    const at = error?.retryAt ? Date.parse(error.retryAt) : Number.NaN;
    return { retryAt: Number.isFinite(at) ? at : null };
  };

  return async (task, root): Promise<GoldenCandidateExecution> => {
    const started = Date.now();
    const { project } = CreateProjectResponse.parse(
      await call("POST", "/projects", { source: { type: "local", path: root } }),
    );
    const start = StartSessionResponse.parse(
      await call("POST", "/sessions", {
        projectId: project.id,
        provider: agent.provider,
        model: agent.model,
        effort: agent.effort,
        autonomy: "full",
        workspace: { mode: "repo_root" },
        purpose: task.title,
        input: { text: task.prompt },
      }),
    );
    if (start.status !== "started") throw new Error(`The session didn't start (${start.status})`);
    const id = start.sessionId;

    let detail: SessionDetail | null;
    let error: string | null = null;
    const answered = new Set<string>();
    for (;;) {
      detail = await read(id, started + timeoutMs).catch((e: unknown) => {
        if (e instanceof TypeError) return null;
        throw e;
      });
      const status = detail?.session.status;
      if (status === "failed") error = detail?.session.startError?.message ?? "The session failed";
      if (detail && status && FINISHED.has(status)) break;
      // One that fails is tried again with the next look.
      if (status === "waiting") await answer(id, answered).catch(() => {});
      if (Date.now() - started > timeoutMs) {
        error = `Not done after ${Math.round(timeoutMs / 60_000)} minutes`;
      }
      if (error) {
        await call("POST", `/sessions/${id}/stop`).catch(() => {});
        // What it spent until then may only be known now.
        detail = await read(id, Date.now() + (opts.settleMs ?? SETTLE_MS));
        break;
      }
      await new Promise((r) => setTimeout(r, opts.pollMs ?? 1_000));
    }
    const cut = await brokenOff(id).catch(() => undefined);
    // An idle agent keeps its process, and after some tasks they fill the machine's memory. One
    // that was broken off would go on by itself, while the task is given to a new session.
    if (!error) await call("POST", `/sessions/${id}/stop`).catch(() => {});
    const usage = detail.usage;
    const tokens: GoldenTaskTokens = {
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      cacheReadTokens: usage?.cachedInputTokens ?? 0,
      cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
    };
    const { provider, model } = detail.session;
    const price = model ? findPrice(provider, model) : null;
    return {
      tokens,
      costUsd:
        usage?.costUsd ??
        (price
          ? priceTokens({ ...tokens, reasoningTokens: usage?.reasoningTokens ?? 0 }, price)
          : 0),
      durationMs: Date.now() - started,
      error: error ?? (cut ? "The provider broke it off" : null),
      ...(cut ? { brokenOff: cut } : {}),
    };
  };
}
