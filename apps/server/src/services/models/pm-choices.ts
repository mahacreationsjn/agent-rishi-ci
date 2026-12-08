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
import type { RouteTarget, RoutingService } from "./routing";

export interface PmModelChoiceDeps {
  connections: () => readonly Connection[];
  providers: () => readonly ProviderInfo[];
  connected: () => boolean;
  roleDefaultProvider?: string | null;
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
  if (projectDefault) push({ source: signInSource(projectDefault), model: null });
  if (deps.roleDefaultProvider && deps.roleDefaultProvider !== "auto") {
    push({ source: signInSource(deps.roleDefaultProvider), model: null });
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
  requested: RequestedPmModel,
): PmModelResolution {
  const choices = listProjectModelChoices(deps, project);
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

  // Fallback: if routing.agent is non-empty, only fall back among routing choices (or policy-allowed
  // alternatives when routing is empty). Wait: if routing.agent has entries, check them in order
  // first, then any other policy-allowed available choices when explicit fallback is needed.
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
      choices.find((c) => c.model === requested.model)
    );
  }
  return undefined;
}

function buildRequestedSkip(
  deps: PmModelChoiceDeps,
  requested: RequestedPmModel,
  choice: PmModelChoice | undefined,
): RouteSkip {
  if (choice) {
    return {
      choice: { source: choice.source, model: choice.model },
      label: choice.connectionName ?? `${choice.provider} sign-in`,
      reason: classifySkipReason(choice),
      detail: choice.reason ?? "not allowed by project policy",
      until: null,
    };
  }
  if (requested.connectionId) {
    const conn = deps.connections().find((c) => c.id === requested.connectionId);
    const source: ModelSource = connectionSource(requested.connectionId);
    if (!conn) {
      return {
        choice: { source, model: requested.model ?? "" },
        label: requested.connectionId,
        reason: "gone",
        detail: "The connection is gone",
        until: null,
      };
    }
    return {
      choice: { source, model: requested.model ?? "" },
      label: conn.name,
      reason: conn.level !== "verified" ? "not_verified" : "not_listed",
      detail:
        conn.level !== "verified"
          ? `${conn.name} isn't verified`
          : requested.model
            ? `${conn.name} doesn't list ${requested.model}`
            : `${conn.name} lists no models yet`,
      until: null,
    };
  }
  const provider =
    requested.provider && requested.provider !== "auto" ? requested.provider : "auto";
  return {
    choice: { source: signInSource(provider), model: requested.model ?? null },
    label: `${provider} sign-in`,
    reason: "not_ready",
    detail: "Requested model is not available",
    until: null,
  };
}

function classifySkipReason(choice: PmModelChoice): RouteSkip["reason"] {
  const detail = (choice.reason ?? "").toLowerCase();
  if (choice.toolCheck === "failed" || detail.includes("tool-call check"))
    return "tool_check_failed";
  if (!choice.allowedByPolicy) return "not_allowed";
  if (detail.includes("isn't verified")) return "not_verified";
  if (detail.includes("doesn't list") || detail.includes("lists no models")) return "not_listed";
  if (detail.includes("usage limit")) return "usage_limit";
  if (detail.includes("budget") || detail.includes("stopped by")) return "budget";
  if (detail.includes("isn't loaded") || detail.includes("is gone")) return "gone";
  return "not_ready";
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
