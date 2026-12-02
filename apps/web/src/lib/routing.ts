import {
  type Capability,
  type CatalogModel,
  type ModelCatalog,
  mediaSourceKind,
  type RouteChoice,
  type RoutedRole,
} from "@agent-rishi/contracts";

/**
 * A role's routing list in Settings (`docs/foundation.md` §6): the choices that can be added,
 * from the model catalog, and the list's own edits. The server checks the list again when it is
 * saved, and each choice again when a session starts.
 */

export const roleCapability = (role: RoutedRole): Capability =>
  role === "utility" ? "utility" : "code-agent";

export const choiceKey = (c: Pick<RouteChoice, "source" | "model">) =>
  `${c.source}\n${c.model ?? ""}`;

/** One choice that can be added, with how it reads. */
export interface RouteOption {
  choice: RouteChoice;
  label: string;
  /** The model profile allows it for the role's capability. */
  allowed: boolean;
}

/**
 * Every choice a role's list can take: each CLI's own default and models, and (not for the
 * utility model, which runs on a CLI's own sign-in) each connection's models.
 */
export function routeOptions(
  catalog: ModelCatalog | undefined,
  role: RoutedRole,
  /** Whether the profile allows a CLI's own default (judged on the model it names). */
  defaultAllowed: (source: string) => boolean = () => true,
): RouteOption[] {
  if (!catalog) return [];
  const capability = roleCapability(role);
  const out: RouteOption[] = [];
  const seenDefault = new Set<string>();
  for (const m of catalog.models) {
    if (mediaSourceKind(m.source)) continue;
    const signIn = m.source.startsWith("sign-in:");
    if (!signIn && role === "utility") continue;
    if (signIn && !seenDefault.has(m.source)) {
      seenDefault.add(m.source);
      out.push({
        choice: { source: m.source, model: null },
        label: `${m.sourceLabel} · its default model`,
        allowed: defaultAllowed(m.source),
      });
    }
    // A CLI's own "default" entry is the choice above, not a model of its own.
    if (signIn && m.model === "default") continue;
    out.push({
      choice: { source: m.source, model: m.model },
      label: `${m.sourceLabel} · ${m.model}`,
      allowed: m.allowed.includes(capability),
    });
  }
  return out;
}

/** How a saved choice reads, and whether it is still known (its source and model). */
export function describeChoice(
  choice: RouteChoice,
  catalog: ModelCatalog | undefined,
  role: RoutedRole,
  defaultAllowed: (source: string) => boolean = () => true,
): { label: string; note: string | null } {
  const models = catalog?.models.filter((m: CatalogModel) => m.source === choice.source) ?? [];
  const sourceLabel = models[0]?.sourceLabel ?? choice.source;
  const label = `${sourceLabel} · ${choice.model ?? "its default model"}`;
  if (!catalog) return { label, note: null };
  if (models.length === 0) return { label, note: "gone" };
  if (choice.model === null) {
    return { label, note: defaultAllowed(choice.source) ? null : "not allowed by the profile" };
  }
  const model = models.find((m) => m.model === choice.model);
  if (!model) return { label, note: "no longer listed" };
  if (!model.allowed.includes(roleCapability(role)))
    return { label, note: "not allowed by the profile" };
  return { label, note: null };
}

/** The list with one choice moved by `by` places (kept within the list). */
export function moved(list: readonly RouteChoice[], index: number, by: -1 | 1): RouteChoice[] {
  const to = index + by;
  if (to < 0 || to >= list.length) return [...list];
  const next = [...list];
  const [item] = next.splice(index, 1);
  if (item) next.splice(to, 0, item);
  return next;
}
