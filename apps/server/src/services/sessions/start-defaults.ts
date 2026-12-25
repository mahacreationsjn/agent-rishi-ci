import type { ProviderInfo, RoleDefaults, Session } from "@agent-rishi/contracts";
import type { StoredStartMeta } from "./repo";

/**
 * The model and effort a new session takes from its role's defaults (Settings > Providers):
 * only on the role's own provider, whose model they name. A session on any other provider (a
 * cross-provider reviewer, a fallback builder, a start naming only a provider) gets null, that
 * provider's own default model and effort. The effort is left out where the provider has none.
 */
export function roleModelDefaults(
  defaults: RoleDefaults,
  provider: string,
  info: ProviderInfo | undefined,
): Pick<Session, "model" | "effort"> {
  if (defaults.provider !== provider) return { model: null, effort: null };
  // An unknown provider (runner not connected yet) is let through, as for plan mode.
  const hasEffort = info?.capabilities.reasoningEffort ?? true;
  return { model: defaults.model, effort: hasEffort ? defaults.effort : null };
}

export function fallbackMeta(): StoredStartMeta {
  return { workspaceMode: "worktree", workspaceFallback: null, forced: null, queuedBehind: [] };
}
