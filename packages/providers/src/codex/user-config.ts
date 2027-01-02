import type { SessionConfigChange } from "../adapter";
import { explicitModel } from "../util/model";
import { readAllCodexModels } from "./models";
import type { Model } from "./protocol/v2";
import type { CodexRpc } from "./rpc";

/** A configured model replaced by the account's default when opening a thread. */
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
 * Model override for `thread/start` or `thread/resume`. Prefers a later session override
 * (`configure` or an earlier fallback) over the initial option, and omits "Default".
 */
export function threadModelParam(
  next: SessionConfigChange["model"],
  initial: string | undefined,
): { model?: string } {
  const model = explicitModel(next === undefined ? initial : next);
  return model ? { model } : {};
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
 * After a thread starts or resumes with no chosen model, compare the model and provider Codex
 * reported (`thread/start` or `thread/resume`) with the account's full `model/list` (including
 * hidden models). When the thread uses the default provider, the list was read, and that model
 * isn't in it, return the list's own visible default and a warning for the session. Otherwise
 * return undefined so Codex keeps its choice.
 */
export async function resolveAccountModel(
  rpc: CodexRpc,
  model: string | null | undefined,
  modelProvider: string | null | undefined,
): Promise<ReplacedModel | undefined> {
  const provider = modelProvider?.trim();
  if (provider && provider !== "openai") return undefined;
  const started = model?.trim();
  if (!started) return undefined;
  let offered: Model[];
  try {
    offered = await readAllCodexModels(rpc, { includeHidden: true });
  } catch {
    return undefined;
  }
  if (!offered.length || offered.some((m) => m.model === started)) return undefined;
  const fallback = offered.find((m) => !m.hidden && m.isDefault && m.model)?.model;
  if (!fallback) return undefined;
  return {
    model: fallback,
    note: `Codex selected '${started}', which is not available for this account; switched to '${fallback}' instead.`,
  };
}
