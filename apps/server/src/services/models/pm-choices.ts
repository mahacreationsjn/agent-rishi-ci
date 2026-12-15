import {
  type BudgetHold,
  type Connection,
  connectionHarness,
  connectionSource,
  type ModelSource,
  type PmModelChoice,
  type Project,
  type ProviderInfo,
  type RouteChoice,
  type RouteSkip,
  type SessionRoute,
  signInSource,
} from "@agent-rishi/contracts";
import { projectDefaultProvider } from "../projects/project-config";
import { autoOrder } from "../sessions/provider-order";
import type { ModelService } from "./model-service";
import { buildRequestedSkip, classifySkipReason } from "./pm-choice-skips";
import type { RouteTarget, RoutingService } from "./routing";

export interface PmModelChoiceDeps {
  connections: () => readonly Connection[];
  providers: () => readonly ProviderInfo[];
  connected: () => boolean;
  /** The provider and model Settings name for the role. */
  roleDefault?: { provider: string; model: string | null };
  routing?: Pick<RoutingService, "list" | "evaluateChoice" | "label" | "ready">;
  models?: Pick<ModelService, "refusal">;
  budgetHolds?: (source: ModelSource) => BudgetHold[];
  eligible?: (target: RouteTarget) => string | null;
}

export interface RequestedPmModel {
  connectionId?: string | null;
  provider?: string | null;
  model?: string | null;
}

export type PmModelResolution =
  | {
      kind: "selected";
      target: RouteTarget;
      route: SessionRoute | null;
      fallbackFrom: RouteSkip | null;
    }
  | {
      kind: "queued";
      reason: string;
      blockerKey: string;
      heldBy: BudgetHold[];
      skipped: RouteSkip[];
    };

/**
 * Evaluate every `(connection or sign-in, model)` candidate for a project in policy priority
 * order: configured `routing.agent`, project default, verified API connections (tool-check
 * passed first), then ready CLI sign-ins.
 */
export function listProjectModelChoices(
  deps: PmModelChoiceDeps,
  project: Pick<Project, "id" | "defaultProvider" | "path"> | null,
): PmModelChoice[] {
  const connections = deps.connections();
  const providers = deps.providers();
  const routingList = deps.routing?.list("agent") ?? [];
  const routingKeys = new Set(routingList.map((c) => `${c.source}\n${c.model ?? ""}`));
  const projectDefault = project ? projectDefaultProvider(project) : null;
  const connById = new Map(connections.map((c) => [c.id, c]));

  const ordered: RouteChoice[] = [];
  const seen = new Set<string>();
  const push = (choice: RouteChoice) => {
    const key = `${choice.source}\n${choice.model ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(choice);
  };

  for (const r of routingList) push(r);
  const { roleDefault } = deps;
  if (projectDefault) {
    // The role's model only means something on the role's own CLI.
    const model = roleDefault?.provider === projectDefault ? roleDefault.model : null;
    push({ source: signInSource(projectDefault), model });
  }
  if (roleDefault && roleDefault.provider !== "auto") {
    push({ source: signInSource(roleDefault.provider), model: roleDefault.model });
  }

  // Verified connections with tool-check-passed models come ahead of unchecked ones.
  const connEntries: Array<{ choice: RouteChoice; passed: boolean }> = [];
  for (const c of connections) {
    const src = connectionSource(c.id);
    if (c.models.length === 0) {
      connEntries.push({ choice: { source: src, model: "" as string }, passed: false });
      continue;
    }
    for (const m of c.models) {
      connEntries.push({
        choice: { source: src, model: m.id },
        passed: m.toolCheck?.result === "passed",
      });
    }
  }
  for (const entry of connEntries) {
    if (entry.passed && entry.choice.model) push(entry.choice);
  }
  for (const entry of connEntries) {
    if (!entry.passed && entry.choice.model) push(entry.choice);
  }

  for (const id of autoOrder(providers.map((p) => p.id))) {
    push({ source: signInSource(id), model: null });
  }

  const out: PmModelChoice[] = [];
  for (const choice of ordered) {
    out.push(evaluateSingleChoice(deps, choice, connById, routingKeys, projectDefault));
  }
  // Surface connections that have no models yet so the PM knows why they aren't usable.
  for (const c of connections) {
    if (c.models.length > 0) continue;
    const provider = connectionHarness(c.provider);
    const target: RouteTarget = { provider, model: null, connectionId: c.id };
    const refused = deps.models?.refusal(target, "code-agent") ?? null;
    const unfit = deps.eligible?.(target) ?? null;
    out.push({
      source: connectionSource(c.id),
      kind: "connection",
      provider,
      connectionId: c.id,
      connectionName: c.name,
      model: null,
      toolCheck: null,
      allowedByPolicy: !refused && !unfit,
      available: false,
      reason: c.level !== "verified" ? `${c.name} isn't verified` : `${c.name} lists no models yet`,
      inRouting: false,
      isProjectDefault: false,
    });
  }
  return out;
}

function evaluateSingleChoice(
  deps: PmModelChoiceDeps,
  choice: RouteChoice,
  connById: ReadonlyMap<string, Connection>,
  routingKeys: ReadonlySet<string>,
  projectDefault: string | null,
): PmModelChoice {
  const isConn = choice.source.startsWith("connection:");
  const connId = isConn ? choice.source.slice("connection:".length) : null;
  const conn = connId ? connById.get(connId) : undefined;
  const provider = isConn
    ? conn
      ? connectionHarness(conn.provider)
      : "opencode"
    : choice.source.slice("sign-in:".length);
  const modelInfo = conn?.models.find((m) => m.id === choice.model);
  const toolCheck = modelInfo?.toolCheck?.result ?? null;
  const target: RouteTarget = { provider, model: choice.model, connectionId: connId };
  const profileRefusal = deps.models?.refusal(target, "code-agent") ?? null;
  const unfit = deps.eligible?.(target) ?? null;
  const allowedByPolicy = !profileRefusal && !unfit && toolCheck !== "failed";

  if (deps.routing) {
    const evaluated = deps.routing.evaluateChoice(choice, "agent", deps.eligible, deps.budgetHolds);
    const available = "target" in evaluated;
    return {
      source: choice.source,
      kind: isConn ? "connection" : "sign-in",
      provider,
      connectionId: connId,
      connectionName: conn?.name ?? null,
      model: choice.model,
      toolCheck,
      allowedByPolicy,
      available,
      reason: available ? null : evaluated.detail,
      inRouting: routingKeys.has(`${choice.source}\n${choice.model ?? ""}`),
      isProjectDefault: !isConn && provider === projectDefault,
    };
  }

  // Fallback evaluation when RoutingService isn't wired (unit test doubles).
  let reason: string | null = profileRefusal ?? unfit;
  if (!reason && isConn) {
    if (!conn) reason = "The connection is gone";
    else if (conn.level !== "verified") reason = `${conn.name} isn't verified`;
    else if (!modelInfo) reason = `${conn.name} doesn't list it`;
    else if (toolCheck === "failed") reason = "it didn't pass the tool-call check";
    else if (deps.connected() && !deps.providers().some((p) => p.id === provider)) {
      reason = `${conn.name} runs in ${provider}, which isn't loaded`;
    }
  } else if (!reason && deps.connected() && !deps.providers().some((p) => p.id === provider)) {
    reason = `${provider} isn't loaded on this computer`;
  }
  const holds = !reason && deps.budgetHolds ? deps.budgetHolds(choice.source) : [];
  if (!reason && holds.length > 0) reason = holds[0]?.reason ?? "Stopped by a budget";
  return {
    source: choice.source,
    kind: isConn ? "connection" : "sign-in",
    provider,
    connectionId: connId,
    connectionName: conn?.name ?? null,
    model: choice.model,
    toolCheck,
    allowedByPolicy,
    available: !reason,
    reason,
    inRouting: routingKeys.has(`${choice.source}\n${choice.model ?? ""}`),
    isProjectDefault: !isConn && provider === projectDefault,
  };
}

/**
 * Pick the requested `(connectionId, model)` or `(provider, model)` when eligible and available,
 * otherwise fall back to the first project-policy-allowed available alternative, or return a
 * `queued` decision with the blocker details when no eligible model can run right now.
 */
export function resolvePmModelSelection(
  deps: PmModelChoiceDeps,
  project: Pick<Project, "id" | "defaultProvider" | "path"> | null,
  asked: RequestedPmModel,
): PmModelResolution {
  const choices = listProjectModelChoices(deps, project);
  const requested = { ...asked, model: listedName(deps, choices, asked) };
  const routingList = deps.routing?.list("agent") ?? [];
  const hasExplicit = Boolean(
    requested.connectionId ||
      requested.model ||
      (requested.provider && requested.provider !== "auto"),
  );

  const skipped: RouteSkip[] = [];
  const allHolds: BudgetHold[] = [];
  let requestedSkip: RouteSkip | null = null;

  if (hasExplicit) {
    const requestedChoice = resolveRequestedCandidate(deps, choices, requested);
    if (requestedChoice?.allowedByPolicy && requestedChoice.available) {
      return {
        kind: "selected",
        target: {
          provider: requestedChoice.provider,
          model: requestedChoice.model,
          connectionId: requestedChoice.connectionId,
        },
        route: null,
        fallbackFrom: null,
      };
    }
    const skip = buildRequestedSkip(deps, requested, requestedChoice);
    requestedSkip = skip;
    skipped.push(skip);
    if (requestedChoice && !requestedChoice.available && deps.budgetHolds) {
      allHolds.push(...deps.budgetHolds(requestedChoice.source));
    }
  }

  // With nothing asked for, only the routing list counts when there is one. A request that can't
  // run goes on to any other allowed choice, the routing list's first (`choices` is in that order).
  const candidates =
    routingList.length > 0 && !hasExplicit ? choices.filter((c) => c.inRouting) : choices;

  for (const c of candidates) {
    if (
      requestedSkip &&
      c.source === requestedSkip.choice.source &&
      c.model === requestedSkip.choice.model
    ) {
      continue;
    }
    if (c.allowedByPolicy && c.available) {
      const target: RouteTarget = {
        provider: c.provider,
        model: c.model,
        connectionId: c.connectionId,
      };
      const label = c.connectionName ?? `${c.provider} sign-in`;
      const route: SessionRoute | null =
        skipped.length > 0
          ? {
              role: "agent",
              chosen: { source: c.source, model: c.model, label },
              skipped,
            }
          : null;
      return { kind: "selected", target, route, fallbackFrom: requestedSkip };
    }
    const skipReason = classifySkipReason(c);
    const label = c.connectionName ?? `${c.provider} sign-in`;
    skipped.push({
      choice: { source: c.source, model: c.model },
      label,
      reason: skipReason,
      detail: c.reason ?? "unavailable",
      until: null,
    });
    if (deps.budgetHolds) allHolds.push(...deps.budgetHolds(c.source));
  }

  const dedupedHolds = dedupeHolds(allHolds);
  const primary = requestedSkip ?? skipped[0];
  const blockerKey = primary
    ? primary.reason === "budget" && dedupedHolds[0]
      ? `budget:${dedupedHolds[0].budgetId}`
      : `${primary.reason}:${primary.choice.source}`
    : "no_eligible_model";
  const reason = primary
    ? `${primary.label}${primary.choice.model ? ` (${primary.choice.model})` : ""}: ${primary.detail}`
    : "No eligible model or connection is available right now.";

  return {
    kind: "queued",
    reason,
    blockerKey,
    heldBy: dedupedHolds,
    skipped,
  };
}

/**
 * The model asked for, as its CLI lists it: OpenCode's ids start with a provider
 * (`opencode/mimo`), which a PM leaves out easily, and the session would fail to start. Added
 * only when one listed model fits; with two, the owner might pay for the wrong one.
 */
function listedName(
  deps: PmModelChoiceDeps,
  choices: readonly PmModelChoice[],
  asked: RequestedPmModel,
): string | null | undefined {
  const { model, provider, connectionId } = asked;
  if (!model || connectionId || model.includes("/")) return model;
  const named = provider && provider !== "auto" ? provider : null;
  const listed = deps
    .providers()
    .filter((p) => !named || p.id === named)
    .flatMap((p) => p.models.flatMap((m) => [m.id, m.resolvedId ?? m.id]));
  if (listed.includes(model)) return model;
  if (choices.some((c) => c.model === model && (!named || c.source === signInSource(named)))) {
    return model;
  }
  const fits = new Set(listed.filter((id) => id.endsWith(`/${model}`)));
  return fits.size === 1 ? [...fits][0] : model;
}

function resolveRequestedCandidate(
  deps: PmModelChoiceDeps,
  choices: readonly PmModelChoice[],
  requested: RequestedPmModel,
): PmModelChoice | undefined {
  if (requested.connectionId) {
    const matching = choices.filter((c) => c.connectionId === requested.connectionId);
    if (requested.model) {
      return matching.find((c) => c.model === requested.model);
    }
    return (
      matching.find((c) => c.allowedByPolicy && c.available && c.toolCheck === "passed") ??
      matching.find((c) => c.allowedByPolicy && c.available) ??
      matching[0]
    );
  }
  if (requested.provider && requested.provider !== "auto") {
    const src = signInSource(requested.provider);
    if (requested.model) {
      const exact = choices.find((c) => c.source === src && c.model === requested.model);
      if (exact) return exact;
      // Evaluate explicit sign-in + model directly if not in default list.
      const connById = new Map(deps.connections().map((c) => [c.id, c]));
      return evaluateSingleChoice(
        deps,
        { source: src, model: requested.model },
        connById,
        new Set(),
        null,
      );
    }
    return choices.find((c) => c.source === src && c.model === null);
  }
  if (requested.model) {
    return (
      choices.find((c) => c.model === requested.model && c.allowedByPolicy && c.available) ??
      choices.find((c) => c.model === requested.model) ??
      signInListing(deps, choices, requested.model)
    );
  }
  return undefined;
}

/** A CLI sign-in whose model list has `model`: the first that can run it, in `choices` order. */
function signInListing(
  deps: PmModelChoiceDeps,
  choices: readonly PmModelChoice[],
  model: string,
): PmModelChoice | undefined {
  const lists = (id: string) =>
    deps.providers().some((p) => p.id === id && p.models.some((m) => m.id === model));
  const ids = new Set(choices.filter((c) => c.kind === "sign-in").map((c) => c.provider));
  const found = [...ids]
    .filter(lists)
    .map((id) =>
      evaluateSingleChoice(deps, { source: signInSource(id), model }, new Map(), new Set(), null),
    );
  return found.find((c) => c.allowedByPolicy && c.available) ?? found[0];
}

function dedupeHolds(holds: BudgetHold[]): BudgetHold[] {
  const seen = new Set<string>();
  const out: BudgetHold[] = [];
  for (const h of holds) {
    const key = `${h.budgetId}\n${h.sessionId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
  }
  return out;
}
