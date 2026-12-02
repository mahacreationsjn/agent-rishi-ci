import { z } from "zod";
import { SessionModelSource } from "./model-profiles";

/**
 * Routing (`docs/foundation.md` §6): each role has an ordered list of choices, a CLI's own
 * sign-in or a connection with a model. A new session left to the settings takes the first
 * choice that can be used now; the ones passed over are kept with it, saying why.
 */

/** The roles with a routing list: the session roles and the utility model. */
export const RoutedRole = z.enum(["orchestrator", "pm", "agent", "utility"]);
export type RoutedRole = z.infer<typeof RoutedRole>;

/**
 * One choice: a source and a model. `model` null is the CLI's own default, only for a sign-in
 * (a connection always names its model).
 */
export const RouteChoice = z
  .strictObject({
    source: SessionModelSource,
    model: z.string().trim().min(1).max(200).nullable(),
  })
  .refine((c) => c.model !== null || c.source.startsWith("sign-in:"), {
    message: "A connection's choice names one of its models",
    path: ["model"],
  });
export type RouteChoice = z.infer<typeof RouteChoice>;

/** A role's list: at most 20 choices, each once. */
export const RouteList = z
  .array(RouteChoice)
  .max(20)
  .refine(
    (list) => new Set(list.map((c) => `${c.source}\n${c.model ?? ""}`)).size === list.length,
    "Each choice can be in the list once",
  );

/** A role's list as stored: the entries that parse, in order, each once (`settings.routing`). */
export function routeList(stored: readonly unknown[]): RouteChoice[] {
  const out: RouteChoice[] = [];
  const seen = new Set<string>();
  for (const entry of stored) {
    const parsed = RouteChoice.safeParse(entry);
    if (!parsed.success) continue;
    const key = `${parsed.data.source}\n${parsed.data.model ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed.data);
  }
  return out.slice(0, 20);
}

/** Why a choice was passed over. */
export const RouteSkipReason = z.enum([
  /** Its CLI isn't loaded on this computer, or its connection is gone. */
  "gone",
  /** Its CLI isn't installed, signed in or new enough. */
  "not_ready",
  /** At its usage limit. */
  "usage_limit",
  /** The connection isn't verified. */
  "not_verified",
  /** The connection doesn't list the model. */
  "not_listed",
  /** The model didn't pass the tool-call check (an agent's choice). */
  "tool_check_failed",
  /** The model profile doesn't allow it. */
  "not_allowed",
  /** It can't run this session (read-only, plan mode, a container, a utility job). */
  "unsupported",
  /** Stopped by a budget (§8, F10b). */
  "budget",
]);
export type RouteSkipReason = z.infer<typeof RouteSkipReason>;

export const RouteSkip = z.strictObject({
  choice: z.strictObject({ source: SessionModelSource, model: z.string().nullable() }),
  /** The source as people name it: a CLI's or a connection's name. */
  label: z.string(),
  reason: RouteSkipReason,
  /** Why, in words. */
  detail: z.string(),
  /** When it can be used again, if known (a usage limit's reset). */
  until: z.string().nullable(),
});
export type RouteSkip = z.infer<typeof RouteSkip>;

/** How a session's start was routed: the choice it took and the ones passed over. */
export const SessionRoute = z.strictObject({
  role: RoutedRole,
  chosen: z.strictObject({
    source: SessionModelSource,
    model: z.string().nullable(),
    label: z.string(),
  }),
  skipped: z.array(RouteSkip),
});
export type SessionRoute = z.infer<typeof SessionRoute>;

/**
 * The line a session shows when its start passed choices over, or null when none was. `time`
 * writes a reset time as people read it (the ISO time as it is by default).
 */
export function routeNotice(
  route: SessionRoute,
  time: (iso: string) => string = (iso) => iso,
): string | null {
  if (route.skipped.length === 0) return null;
  const named = (label: string, model: string | null) => `${label}${model ? ` (${model})` : ""}`;
  const why = route.skipped.map((s) => {
    const until = s.until ? ` until ${time(s.until)}` : "";
    return `${named(s.label, s.choice.model)}: ${s.detail}${until}`;
  });
  return `Started on ${named(route.chosen.label, route.chosen.model)}: ${why.join("; ")}.`;
}
