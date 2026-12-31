import type { OneShotUsage } from "@agent-rishi/contracts";
import { startAgent } from "../acp/process";
import { withInstructions } from "../acp/prompt";
import type {
  AcpIncoming,
  AcpPermissionRequest,
  AcpPermissionResult,
  AcpPromptResult,
  AcpSessionNotification,
  AcpSessionSetup,
} from "../acp/protocol";
import { AcpRpcError, METHOD_NOT_FOUND } from "../acp/rpc";
import { setModel, setOption } from "../acp/setup";
import type { ResolvedCommand } from "../util/exec";
import { explicitModel } from "../util/model";
import { scratchFolder } from "../util/scratch-folder";
import { count } from "../util/text";
import {
  type OneShotAnswer,
  type OneShotRequest,
  oneShotSignal,
  oneShotUsage,
  type UtilityModel,
} from "../utility";
import { AGY_EFFORT_OPTION } from "./models";
import { AGY_ACP_ARGS } from "./probe";

/** Empty string = the model selected in Antigravity CLI. */
export const AGY_UTILITY_MODEL = "";

/** Refuse whatever the CLI asks to do: the text it reads may come from anyone. */
async function refuse({ method, params }: AcpIncoming): Promise<AcpPermissionResult> {
  if (method !== "session/request_permission") {
    throw new AcpRpcError(METHOD_NOT_FOUND, "not supported");
  }
  const { options } = params as AcpPermissionRequest;
  const no = options.find((o) => o.kind === "reject_once");
  return {
    outcome: no ? { outcome: "selected", optionId: no.optionId } : { outcome: "cancelled" },
  };
}

/**
 * One-shot call on Antigravity CLI for the utility model. It has no call without tools, so this is
 * a short session under Agent Rishi's strict settings (`cliDir`), in which it asks before every
 * tool, and each ask is refused. No MCP servers of Agent Rishi's, low effort, closed after the
 * answer. The CLI keeps the conversation in its own history, as it does for sessions.
 */
export class AntigravityUtilityModel implements UtilityModel {
  readonly providerId = "antigravity";
  readonly defaultModel = AGY_UTILITY_MODEL;

  constructor(
    private readonly resolveExecutable: () => Promise<ResolvedCommand>,
    private readonly cliDir: () => string,
  ) {}

  async runOneShot(request: OneShotRequest): Promise<OneShotAnswer> {
    const { signal, dispose } = oneShotSignal(request);
    let stop: (error: Error) => void = () => {};
    const stopped = new Promise<never>((_, reject) => {
      stop = reject;
    });
    stopped.catch(() => undefined);
    const onAbort = () =>
      stop(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    let started: Awaited<ReturnType<typeof startAgent>> | undefined;
    let text = "";
    try {
      const exe = await Promise.race([this.resolveExecutable(), stopped]);
      const cwd = scratchFolder();
      const starting = startAgent(
        exe,
        {
          onNotification: ({ method, params }) => {
            if (method !== "session/update") return;
            const { update } = params as AcpSessionNotification;
            if (update.sessionUpdate !== "agent_message_chunk") return;
            const { content } = update as { content?: { type?: string; text?: string } };
            if (content?.type === "text") text += content.text ?? "";
          },
          onRequest: refuse,
          onExit: (_code, tail) =>
            stop(new Error(`Antigravity CLI exited: ${tail.trim().slice(-300) || "no reason"}`)),
        },
        // Without its own folder it would run on the user's settings, whose rules may allow tools.
        { args: [...AGY_ACP_ARGS, "--cli_dir_name", this.cliDir()], label: "Antigravity CLI", cwd },
      );
      // Stopped while it started: it is closed once it has.
      starting.then(({ rpc }) => (signal.aborted ? rpc.close() : undefined)).catch(() => undefined);
      started = await Promise.race([starting, stopped]);
      return await Promise.race([this.answer(started.rpc, cwd, request, () => text), stopped]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      dispose();
      await started?.rpc.close();
    }
  }

  private async answer(
    rpc: Awaited<ReturnType<typeof startAgent>>["rpc"],
    cwd: string,
    request: OneShotRequest,
    said: () => string,
  ): Promise<OneShotAnswer> {
    let setup = await rpc.request<AcpSessionSetup>("session/new", { cwd, mcpServers: [] });
    const sessionId = setup.sessionId;
    if (!sessionId) throw new Error("Antigravity CLI opened no session");
    const model = explicitModel(request.model ?? AGY_UTILITY_MODEL);
    if (model) setup = await setModel(rpc, sessionId, setup, model);
    await setOption(rpc, sessionId, setup, AGY_EFFORT_OPTION, "low").catch(() => undefined);
    const input = withInstructions({ text: request.prompt, attachments: [] }, request.system);
    const result = await rpc.request<AcpPromptResult>("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: input.text }],
    });
    const usage = promptUsage(result?.usage);
    return { text: said().trim(), ...(model ? { model } : {}), ...(usage ? { usage } : {}) };
  }
}

/**
 * The token counts a `session/prompt` result reports. Antigravity CLI counts cached tokens only
 * in `cachedReadTokens` and `cachedWriteTokens`, so `inputTokens` is already the fresh input.
 */
export function promptUsage(usage: AcpPromptResult["usage"]): OneShotUsage | undefined {
  if (!usage) return undefined;
  return oneShotUsage({
    inputTokens: count(usage.inputTokens),
    outputTokens: count(usage.outputTokens),
    cachedInputTokens: count(usage.cachedReadTokens),
    cacheWriteTokens: count(usage.cachedWriteTokens),
    reasoningTokens: count(usage.thoughtTokens),
  });
}
