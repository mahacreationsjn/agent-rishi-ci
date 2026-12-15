import {
  connectionSource,
  type ModelSource,
  type PmModelChoice,
  type RouteSkip,
  signInSource,
} from "@agent-rishi/contracts";
import type { PmModelChoiceDeps, RequestedPmModel } from "./pm-choices";

/** Why what was asked for wasn't used. */
export function buildRequestedSkip(
  deps: Pick<PmModelChoiceDeps, "connections">,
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

/** A choice's reason as a route's skip reason. */
export function classifySkipReason(choice: PmModelChoice): RouteSkip["reason"] {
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
