import {
  type BudgetHold,
  type Capability,
  type Connection,
  connectionHarness,
  type ModelSource,
  type ProviderInfo,
  type RouteChoice,
  type RoutedRole,
  type RouteSkip,
  type RouteSkipReason,
  routeList,
  type SessionRoute,
  type Settings,
} from "@agent-rishi/contracts";
import { ServiceError } from "../errors";
import type { ModelTarget } from "./model-service";

/**
 * Thrown by `RoutingService.route` when every usable choice in the list is stopped by a budget
 * (§6, §8 F10b), carrying the budget holds and every skipped choice's reason so the start waits
 * as a routable start instead of failing with `no_route`.
 */
export class RouteBudgetHeldError extends Error {
  constructor(
    readonly holds: BudgetHold[],
    readonly skipped: RouteSkip[],
    message: string,
  ) {
    super(message);
    this.name = "RouteBudgetHeldError";
  }
}

/**
 * Routing (`docs/foundation.md` §6): a role's ordered choices (`settings.routing.<role>`), and the
 * first one that can be used now. A choice is passed over, with the reason kept, when:
 * - its CLI isn't loaded, or its connection is gone;
 * - its CLI isn't ready (installed, signed in, new enough) or is at its usage limit;
 * - its connection isn't verified, or doesn't list the model;
 * - for an agent role, the model didn't pass the tool-call check;
 * - the model profile doesn't allow it (§5);
 * - it can't run what is being started (`eligible`).
 * An empty list routes nothing: the caller does what it did before routing.
 */

/** Where a routed session runs: a CLI and model (null: its default), on a connection or not. */
export interface RouteTarget {
  provider: string;
  model: string | null;
  connectionId: string | null;
}

export interface Routed {
  target: RouteTarget;
  route: SessionRoute;
}

/**
 * Whether two routing choices are the same: source and model as listed. Compared as chosen,
 * not as a session runs, since a session's model may become the full id its CLI reports.
 */
export function sameChoice(
  a: Pick<RouteChoice, "source" | "model">,
  b: Pick<RouteChoice, "source" | "model">,
): boolean {
  return a.source === b.source && a.model === b.model;
}

/** How a start left to settings would be routed now: the choice, or why none can be used. */
export type RouteCheck = { routed: Routed } | { refused: string; heldByBudget?: true };

/** Whether a CLI can take new work now, as provider availability says (`factory/availability`). */
export interface Runnable {
  runnable: boolean;
  reason: string | null;
  until: string | null;
}

export interface RoutingDeps {
  settings: () => Settings;
  providers: () => readonly ProviderInfo[];
  /** Whether the runner is connected: until it is, a CLI it hasn't listed isn't "gone". */
  connected: () => boolean;
  connections: () => readonly Connection[];
  /** Why the model profile refuses a target, or null (`ModelService.refusal`). */
  refusal: (
    target: ModelTarget,
    capability: Capability,
    opts?: { unnamedDefault?: boolean },
  ) => string | null;
  /** Whether a CLI can take new work now; absent, or before it is known, every loaded one can. */
  runnable?: (provider: string) => Runnable;
  /**
   * A usage limit a source's sessions met, while it holds (`UsageLimits`, F8b): by source, so
   * a connection and its CLI's own sign-in, or two connections, are judged apart.
   */
  limited?: (source: string) => { until: string | null } | null;
}

/** The capability a role's sessions need (§5). */
export const roleCapability = (role: RoutedRole): Capability =>
  role === "utility" ? "utility" : "code-agent";

export class RoutingService {
  constructor(private readonly deps: RoutingDeps) {}

  /**
   * Whether a CLI can take new work now (installed, signed in, not at its usage limit, its own
   * or one its sign-in's sessions met). Before
   * the runner is there it isn't known, and counts as yes: the launch decides.
   */
  ready(provider: string): boolean {
    if (!this.deps.connected()) return true;
    if (!this.deps.providers().some((p) => p.id === provider)) return false;
    if (this.deps.limited?.(`sign-in:${provider}`)) return false;
    return this.deps.runnable?.(provider).runnable ?? true;
  }

  /** The role's list as stored, the entries that parse. */
  list(role: RoutedRole): RouteChoice[] {
    return routeList(this.deps.settings().routing[role]);
  }

  /** How people name a choice's source. */
  label(choice: Pick<RouteChoice, "source" | "model">): string {
    if (choice.source.startsWith("connection:")) {
      const id = choice.source.slice("connection:".length);
      return this.deps.connections().find((c) => c.id === id)?.name ?? "a connection that is gone";
    }
    const id = choice.source.slice("sign-in:".length);
    const name = this.deps.providers().find((p) => p.id === id)?.displayName ?? id;
    return `${name} sign-in`;
  }

  /**
   * Evaluate one routing choice against runner readiness, connection verification, tool check,
   * usage limits, model profile, `eligible`, and `budget`.
   */
  evaluateChoice(
    choice: Pick<RouteChoice, "source" | "model">,
    role: RoutedRole,
    eligible?: (target: RouteTarget) => string | null,
    budget?: (source: ModelSource) => BudgetHold[],
  ): { choice: RouteChoice; target: RouteTarget } | (RouteSkip & { budgetHolds?: BudgetHold[] }) {
    const capability = roleCapability(role);
    const providers = this.deps.providers();
    const connected = this.deps.connected();
    const loaded = (id: string) => !connected || providers.some((p) => p.id === id);
    const normalized: RouteChoice = { source: choice.source, model: choice.model };
    const skip = (
      reason: RouteSkipReason,
      detail: string,
      until: string | null = null,
      budgetHolds?: BudgetHold[],
    ) => ({
      choice: normalized,
      label: this.label(normalized),
      reason,
      detail,
      until,
      ...(budgetHolds ? { budgetHolds } : {}),
    });
    let target: RouteTarget;
    if (choice.source.startsWith("connection:")) {
      const id = choice.source.slice("connection:".length);
      const c = this.deps.connections().find((x) => x.id === id);
      if (!c) return skip("gone", "The connection is gone");
      if (role === "utility") {
        return skip("unsupported", "The utility model runs only on a CLI's own sign-in for now");
      }
      if (c.level !== "verified") return skip("not_verified", `${c.name} isn't verified`);
      const model = c.models.find((m) => m.id === choice.model);
      if (!model) return skip("not_listed", `${c.name} doesn't list it`);
      if (model.toolCheck?.result === "failed") {
        return skip("tool_check_failed", "it didn't pass the tool-call check");
      }
      const provider = connectionHarness(c.provider);
      if (!loaded(provider))
        return skip("gone", `${c.name} runs in ${provider}, which isn't loaded`);
      target = { provider, model: choice.model, connectionId: c.id };
    } else {
      const provider = choice.source.slice("sign-in:".length);
      if (!loaded(provider)) return skip("gone", `${provider} isn't loaded on this computer`);
      // Readiness is known only once the runner is there; until then the launch decides.
      const state = connected ? this.deps.runnable?.(provider) : undefined;
      if (state && !state.runnable) {
        const limited = /usage limit/i.test(state.reason ?? "");
        return skip(
          limited ? "usage_limit" : "not_ready",
          `${this.label(normalized)} is ${state.reason ?? "not ready"}`,
          state.until,
        );
      }
      target = { provider, model: choice.model, connectionId: null };
    }
    // A limit its own sessions met: this sign-in or this connection, not its CLI as a whole.
    const limit = this.deps.limited?.(choice.source);
    if (limit) {
      return skip("usage_limit", `${this.label(normalized)} is at its usage limit`, limit.until);
    }
    const refused = this.deps.refusal(target, capability, {
      unnamedDefault: role === "utility",
    });
    if (refused) return skip("not_allowed", refused);
    const unfit = eligible?.(target);
    if (unfit) return skip("unsupported", unfit);
    if (role !== "utility" && budget) {
      const holds = budget(choice.source);
      if (holds.length > 0) {
        return skip("budget", holds[0]?.reason ?? "Stopped by a budget", null, holds);
      }
    }
    return { choice: normalized, target };
  }

  /**
   * Every choice of the role's list in order, each as a target or why it is passed over. What
   * `route` and the utility model's attempts both read.
   */
  candidates(
    role: RoutedRole,
    eligible?: (target: RouteTarget) => string | null,
    budget?: (source: ModelSource) => BudgetHold[],
  ): Array<
    { choice: RouteChoice; target: RouteTarget } | (RouteSkip & { budgetHolds?: BudgetHold[] })
  > {
    return this.list(role).map((choice) => this.evaluateChoice(choice, role, eligible, budget));
  }

  /**
   * The first usable choice of the role's list, with the ones passed over; null when the list
   * is empty. Throws `RouteBudgetHeldError` when every usable choice is stopped by a budget, or
   * `no_route` when none can be used, naming each with its reason.
   */
  route(
    role: RoutedRole,
    eligible?: (target: RouteTarget) => string | null,
    budget?: (source: ModelSource) => BudgetHold[],
  ): Routed | null {
    const all = this.candidates(role, eligible, budget);
    if (all.length === 0) return null;
    const skipped: RouteSkip[] = [];
    const budgetHolds: BudgetHold[] = [];
    for (const c of all) {
      if ("reason" in c) {
        const { budgetHolds: holds, ...publicSkip } = c;
        skipped.push(publicSkip);
        if (holds?.length) budgetHolds.push(...holds);
        continue;
      }
      return {
        target: c.target,
        route: {
          role,
          chosen: { source: c.choice.source, model: c.choice.model, label: this.label(c.choice) },
          skipped,
        },
      };
    }
    const why = skipped.map(
      (s) => `${s.label}${s.choice.model ? ` (${s.choice.model})` : ""}: ${s.detail}`,
    );
    const message = `None of the ${role === "pm" ? "PM" : role}'s routing choices can be used now. ${why.join("; ")}. Change the list in Settings › Providers.`;
    if (budgetHolds.length > 0) {
      throw new RouteBudgetHeldError(dedupeHolds(budgetHolds), skipped, message);
    }
    throw new ServiceError(409, "no_route", message);
  }
}

function dedupeHolds(holds: BudgetHold[]): BudgetHold[] {
  const seen = new Set<string>();
  const out: BudgetHold[] = [];
  for (const h of holds) {
    const k = `${h.budgetId}\n${h.sessionId ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(h);
  }
  return out;
}
