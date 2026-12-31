import { randomUUID } from "node:crypto";
import type { BudgetHold, BudgetTarget } from "@agent-rishi/contracts";
import type { EventStore } from "../events/store";
import type { RoutingService } from "./models/routing";
import type { UtilityUsage } from "./utility";

/** How the container wires the utility service (§7.4) to routing, budgets and the ledger. */

/**
 * The utility model's routing list (`docs/foundation.md` §6) as the candidates to try, each with
 * its model, and the choices it passes over; null when the list is empty.
 */
export function utilityRoutes(routing: Pick<RoutingService, "candidates">) {
  const all = routing.candidates("utility");
  if (all.length === 0) return null;
  return {
    candidates: all.flatMap((c) =>
      "target" in c
        ? [{ provider: c.target.provider, ...(c.target.model ? { model: c.target.model } : {}) }]
        : [],
    ),
    skipped: all.flatMap((c) => ("reason" in c ? [`${c.label}: ${c.detail}`] : [])),
  };
}

/** Puts what a small job used into the usage ledger, as `usage.utility.recorded`. */
export function utilityLedger(store: EventStore) {
  return (u: UtilityUsage): void => {
    store.append([
      {
        type: "usage.utility.recorded",
        sessionId: null,
        payload: {
          jobId: randomUUID(),
          job: u.job.slice(0, 100),
          provider: u.provider,
          model: u.model,
          projectId: u.projectId,
          usage: u.usage,
          ...(u.failed ? { failed: true } : {}),
          at: new Date().toISOString(),
        },
      },
    ]);
  };
}

/**
 * Why a spent budget stops a small job on `provider` for this project, or null. A job is counted
 * as an agent's work on the CLI's own sign-in, as its ledger row is, and in no session.
 */
export function utilityHold(gate: (target: BudgetTarget) => BudgetHold[]) {
  return (provider: string, model: string | undefined, projectId: string | null): string | null =>
    gate({
      projectId,
      role: "agent",
      connection: `sign-in:${provider}`,
      sessionId: null,
      provider,
      model: model || null,
    })[0]?.reason ?? null;
}
