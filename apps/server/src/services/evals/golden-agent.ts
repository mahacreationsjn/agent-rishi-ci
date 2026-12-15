import {
  CreateProjectResponse,
  type GoldenTaskTokens,
  type ReasoningEffort,
  SessionDetail,
  StartSessionResponse,
} from "@agent-rishi/contracts";
import { findPrice, priceTokens } from "../usage/prices";
import type { GoldenCandidateExecution, GoldenTaskExecutor } from "./golden-runner";

/**
 * A golden task done by an agent session of a running Agent Rishi server (docs/evals.md): the
 * snapshot becomes a project, the task's prompt the first message, at the Full level, in the
 * snapshot itself. A session that stops to ask something has failed: nobody is there to answer.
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

const FINISHED = new Set(["idle", "completed", "failed", "stopped", "interrupted"]);
const DEFAULT_TIMEOUT_MS = 45 * 60_000;

export function sessionExecutor(
  api: GoldenApi,
  agent: GoldenAgent,
  opts: { timeoutMs?: number; pollMs?: number } = {},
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

    let detail: SessionDetail;
    let error: string | null = null;
    for (;;) {
      detail = SessionDetail.parse(await call("GET", `/sessions/${id}`));
      const { status } = detail.session;
      if (status === "failed") error = detail.session.startError?.message ?? "The session failed";
      if (FINISHED.has(status)) break;
      if (status === "waiting") error = "It stopped to ask something";
      else if (Date.now() - started > timeoutMs) {
        error = `Not done after ${Math.round(timeoutMs / 60_000)} minutes`;
      }
      if (error) {
        await call("POST", `/sessions/${id}/stop`).catch(() => {});
        break;
      }
      await new Promise((r) => setTimeout(r, opts.pollMs ?? 1_000));
    }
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
      error,
    };
  };
}
