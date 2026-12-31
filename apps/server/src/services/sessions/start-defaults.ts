import {
  isReadableModelList,
  type ModelInfo,
  type ProviderInfo,
  type Role,
  type RoleDefaults,
  type Session,
  supportsNewest,
} from "@agent-rishi/contracts";
import type { NewestModelService } from "../models/newest-model";
import { projectDefaultProvider } from "../projects/project-config";
import type { StoredStartMeta } from "./repo";

/**
 * Optional context for resolving a role's `followNewest` model when creating a new session.
 */
export interface RoleModelContext {
  newest?: Pick<NewestModelService, "resolveForNewSession">;
  role: Role;
  projectId: string | null;
  projectDefaultOverrides?: boolean;
  /** Target machine key (`"local"` for the home runner, else target id / runner id). */
  targetKey?: string;
  models?: readonly ModelInfo[];
  hasConnection?: boolean;
}

function isHandPickedConcrete(defaults: RoleDefaults, models: readonly ModelInfo[]): boolean {
  return Boolean(
    defaults.model &&
      defaults.model !== "default" &&
      isReadableModelList(models) &&
      !supportsNewest(models, defaults.model),
  );
}

/**
 * The model and effort a new session takes from its role's defaults (Settings > Providers):
 * only on the role's own provider, whose model they name. When `followNewest` is enabled and
 * `ctx.newest` is wired, resolves against the target runner's model list without touching any
 * running session. A session on any other provider gets null, that provider's own default model
 * and effort. The effort is left out where the provider has none.
 */
export function roleModelDefaults(
  defaults: RoleDefaults,
  provider: string,
  info: ProviderInfo | undefined,
  ctx?: RoleModelContext,
): Pick<Session, "model" | "effort"> {
  if (defaults.provider !== provider) return { model: null, effort: null };
  // An unknown provider (runner not connected yet) is let through, as for plan mode.
  const hasEffort = info?.capabilities.reasoningEffort ?? true;
  const effort = hasEffort ? defaults.effort : null;
  if (defaults.followNewest && ctx?.newest) {
    const models = ctx.models ?? info?.models ?? [];
    if (isHandPickedConcrete(defaults, models)) {
      return { model: defaults.model, effort };
    }
    const model = ctx.newest.resolveForNewSession({
      role: ctx.role,
      provider,
      models,
      targetKey: ctx.targetKey ?? "local",
      projectId: ctx.projectId,
      projectDefaultOverrides: ctx.projectDefaultOverrides,
      hasConnection: ctx.hasConnection,
    });
    return { model, effort };
  }
  return { model: defaults.model, effort };
}

export function fallbackMeta(): StoredStartMeta {
  return { workspaceMode: "worktree", workspaceFallback: null, forced: null, queuedBehind: [] };
}

/** True when a newly created session uses its role's `followNewest` model (no explicit pick). */
export function followsNewestSession(
  defaults: RoleDefaults,
  provider: string,
  req: { model?: string | null; connectionId?: string | null },
  routed: unknown,
  models: readonly ModelInfo[] = [],
): boolean {
  if (isHandPickedConcrete(defaults, models)) return false;
  return Boolean(
    defaults.followNewest &&
      !routed &&
      !req.connectionId &&
      req.model === undefined &&
      defaults.provider === provider,
  );
}

/** Resolve role model defaults for a new session, wiring `newestModel` when present. */
export function roleStartDefaults(
  d: {
    settings: { get(): { providers: Record<Role, RoleDefaults> } };
    newestModel?: RoleModelContext["newest"];
  },
  role: Role,
  provider: string,
  info: ProviderInfo | undefined,
  project: (Parameters<typeof projectDefaultProvider>[0] & { id: string }) | null,
): Pick<Session, "model" | "effort"> {
  return roleModelDefaults(d.settings.get().providers[role], provider, info, {
    newest: d.newestModel,
    role,
    projectId: project?.id ?? null,
    projectDefaultOverrides: Boolean(project && projectDefaultProvider(project)),
  });
}

/** Extra `StoredStartMeta` flags computed for a new session start. */
export function extraStartMeta(
  d: {
    settings: { get(): { providers: Record<Role, RoleDefaults> } };
    runner?: { providers(): readonly ProviderInfo[] };
  },
  req: { role: Role; model?: string | null; connectionId?: string | null },
  provider: string,
  routed: unknown,
  rolePredecessorId?: string,
): Partial<StoredStartMeta> {
  const defaults = d.settings.get().providers[req.role];
  const models = d.runner?.providers().find((p) => p.id === provider)?.models ?? [];
  return {
    ...(followsNewestSession(defaults, provider, req, routed, models)
      ? { followNewest: true as const }
      : {}),
    ...(rolePredecessorId ? { rolePredecessorId } : {}),
    ...(req.role !== "agent" ? { roleProvider: defaults.provider } : {}),
  };
}
