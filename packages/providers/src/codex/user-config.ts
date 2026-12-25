import type { SessionConfigChange } from "../adapter";
import { explicitModel } from "../util/model";
import type { Model } from "./protocol/v2";
import type { CodexRpc } from "./rpc";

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
