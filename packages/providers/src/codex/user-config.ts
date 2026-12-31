import type { ModelInfo } from "@agent-rishi/contracts";
import type { SessionConfigChange } from "../adapter";
import { explicitModel } from "../util/model";
import { readCodexModels } from "./models";
import type { Model } from "./protocol/v2";
import type { CodexRpc } from "./rpc";

/** A configured model replaced by the account's default before starting a new thread. */
export interface ReplacedModel {
  model: string;
  note: string;
}

/** The variables the user's own Codex config keeps from commands, for a connection's override. */
export async function userExcludes(rpc: CodexRpc, cwd: string): Promise<string[]> {
  const params = { cwd, includeLayers: false };
  const { config } = await rpc.request<{ config: Record<string, unknown> }>("config/read", params);
  const policy = config.shell_environment_policy as { exclude?: unknown } | null | undefined;
  const list = Array.isArray(policy?.exclude) ? policy.exclude : [];
  return list.filter((name): name is string => typeof name === "string");
}

/**
 * The `turn/start` model override: undefined keeps the thread's model. Switching back to
 * "Default" mid-session needs a real id, so it is resolved from Codex's model list.
 */
export async function turnModel(
  rpc: CodexRpc,
  change: SessionConfigChange["model"],
): Promise<string | undefined> {
  if (change === undefined) return undefined;
  const explicit = explicitModel(change);
  if (explicit) return explicit;
  try {
    const list = await rpc.request<{ data: Model[] }>("model/list", {});
    return list.data.find((m) => m.isDefault)?.model;
  } catch {
    return undefined;
  }
}

/**
 * Before a new thread starts with no chosen model, compare the user's configured model
 * (`config/read`) with the account's `model/list`. When the config uses the default provider,
 * the list was read, and the configured model isn't in it, return the list's own default and a
 * warning for the session. Otherwise return undefined so Codex keeps its configured choice.
 */
export async function resolveConfiguredModel(
  rpc: CodexRpc,
  cwd?: string | null,
): Promise<ReplacedModel | undefined> {
  let config: Record<string, unknown>;
  try {
    const params = cwd ? { cwd, includeLayers: false } : { includeLayers: false };
    ({ config } = await rpc.request<{ config: Record<string, unknown> }>("config/read", params));
  } catch {
    return undefined;
  }
  const provider =
    typeof config.model_provider === "string" ? config.model_provider.trim() : undefined;
  if (provider && provider !== "openai") return undefined;
  const configured = typeof config.model === "string" ? config.model.trim() : undefined;
  if (!configured) return undefined;
  let offered: ModelInfo[];
  try {
    offered = await readCodexModels(rpc);
  } catch {
    return undefined;
  }
  if (!offered.length || offered.some((m) => m.id === configured)) return undefined;
  const fallback = offered.find((m) => m.isDefault)?.id;
  if (!fallback) return undefined;
  return {
    model: fallback,
    note: `Codex's configured model '${configured}' is not available for this account; started on '${fallback}' instead.`,
  };
}
