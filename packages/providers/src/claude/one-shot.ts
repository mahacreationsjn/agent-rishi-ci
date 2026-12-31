import type { OneShotUsage } from "@agent-rishi/contracts";
import type { ResolvedCommand } from "../util/exec";
import { explicitModel } from "../util/model";
import { scratchFolder } from "../util/scratch-folder";
import { count, headOf, num, str } from "../util/text";
import {
  type OneShotAnswer,
  OneShotError,
  type OneShotRequest,
  oneShotSignal,
  oneShotUsage,
  type UtilityModel,
} from "../utility";
import { claudeEnv, executableOptions } from "./options";
import { loadClaudeSdk } from "./sdk";
import { usageFromResult } from "./usage";

/**
 * What a one-shot used, from its `result` message: `modelUsage` (per model, as for sessions),
 * else the top-level `usage`; undefined when the message carries neither.
 */
export function resultUsage(result: unknown): OneShotUsage | undefined {
  const r = result as { modelUsage?: unknown; usage?: unknown };
  if (r.modelUsage && typeof r.modelUsage === "object" && Object.keys(r.modelUsage).length > 0) {
    return oneShotUsage(usageFromResult(result, undefined));
  }
  if (!r.usage || typeof r.usage !== "object") return undefined;
  const u = r.usage as Record<string, unknown>;
  return oneShotUsage({
    inputTokens: count(u.input_tokens),
    outputTokens: count(u.output_tokens),
    cachedInputTokens: count(u.cache_read_input_tokens),
    cacheWriteTokens: count(u.cache_creation_input_tokens),
    costUsd: num(result, "total_cost_usd"),
  });
}

/** The model that used the most tokens in a `result` message's `modelUsage`, if any. */
function answeringModel(result: unknown): string | undefined {
  const byModel = (result as { modelUsage?: unknown }).modelUsage;
  if (!byModel || typeof byModel !== "object") return undefined;
  let best: { model: string; tokens: number } | undefined;
  for (const [model, entry] of Object.entries(byModel as Record<string, unknown>)) {
    const e = (entry ?? {}) as { inputTokens?: unknown; outputTokens?: unknown };
    const tokens = (Number(e.inputTokens) || 0) + (Number(e.outputTokens) || 0);
    if (model && (!best || tokens > best.tokens)) best = { model, tokens };
  }
  return best?.model;
}

/**
 * Why a one-shot's `result` message failed. An error the CLI reports as a turn (a usage limit, an
 * API error) arrives as `subtype: "success"` with `is_error` and the reason in `result`; other
 * failures carry it in `errors`. Without the reason the log said only "failed: success".
 */
export function oneShotFailure(message: {
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  errors?: unknown;
}): string {
  const errors = Array.isArray(message.errors)
    ? message.errors.filter((e): e is string => typeof e === "string" && e.trim() !== "")
    : [];
  const result = typeof message.result === "string" ? message.result.trim() : "";
  const reason = [...errors, ...(result ? [result] : [])].join("; ").replace(/\s+/g, " ");
  const kind = message.subtype && message.subtype !== "success" ? message.subtype : "error";
  return `Utility model failed (${kind})${reason ? `: ${headOf(reason, 300)}` : ""}`;
}

/** Default utility model: the CLI's small-model alias. */
export const CLAUDE_UTILITY_MODEL = "haiku";

/**
 * One-shot Claude call for the utility model: one turn, no tools, no MCP servers, no settings
 * or hooks loaded, nothing persisted.
 */
export class ClaudeUtilityModel implements UtilityModel {
  readonly providerId = "claude";
  readonly defaultModel = CLAUDE_UTILITY_MODEL;

  constructor(private readonly resolveExecutable: () => ResolvedCommand | undefined) {}

  async runOneShot(request: OneShotRequest): Promise<OneShotAnswer> {
    const exe = this.resolveExecutable();
    if (!exe) throw new Error("Claude Code is not installed");
    const { signal, dispose } = oneShotSignal(request);
    const abortController = new AbortController();
    signal.addEventListener("abort", () => abortController.abort(), { once: true });
    try {
      const { query } = await loadClaudeSdk();
      const q = query({
        prompt: request.prompt,
        options: {
          ...executableOptions(exe),
          cwd: scratchFolder(),
          model: explicitModel(request.model) ?? CLAUDE_UTILITY_MODEL,
          maxTurns: 1,
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: [],
          persistSession: false,
          permissionMode: "dontAsk",
          thinking: { type: "disabled" },
          ...(request.system ? { systemPrompt: request.system } : {}),
          env: claudeEnv(undefined),
          abortController,
        },
      });
      let text = "";
      for await (const message of q) {
        if (message.type === "assistant" && !message.parent_tool_use_id) {
          for (const block of message.message.content) {
            if (block.type === "text") text += block.text;
          }
        }
        if (message.type === "result") {
          const usage = resultUsage(message);
          const model = answeringModel(message);
          if (message.subtype !== "success" || message.is_error) {
            throw new OneShotError(oneShotFailure(message), usage, model);
          }
          return { text: (str(message, "result") ?? text).trim(), model, usage };
        }
      }
      if (signal.aborted)
        throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
      return { text: text.trim() };
    } finally {
      dispose();
    }
  }
}
