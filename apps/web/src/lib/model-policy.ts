import {
  type Capability,
  connectionFacts,
  type ModelPolicyResponse,
  namedDefault,
  type ProviderInfo,
  profileAllows,
} from "@agent-rishi/contracts";
import { useQuery } from "@tanstack/react-query";
import { useClient } from "@/lib/api";

/**
 * The model profile in the pickers (`docs/foundation.md` §5): a model it doesn't allow for agent
 * sessions is left out, except the one already chosen, which stays, marked. The server refuses
 * such a model whatever the picker shows; while the profile is loading, nothing is left out.
 */

export const modelPolicyKey = ["models", "policy"] as const;

/** The profile as it applies now, or null while it loads. */
export function useModelPolicy(): ModelPolicyResponse | null {
  const client = useClient();
  return (
    useQuery({ queryKey: modelPolicyKey, queryFn: () => client.models.policy(), staleTime: 30_000 })
      .data ?? null
  );
}

/** The note a chosen model the profile doesn't allow carries in a picker. */
export const NOT_ALLOWED_NOTE = "Not allowed by the model profile";

/** What a picker checks models for: a capability, and how a CLI's default is read. */
export interface PickerUse {
  capability: Capability;
  /**
   * The CLI's default isn't the one it names for sessions (the utility model's own): it counts
   * only when the profile allows every model of that CLI, as the server reads it.
   */
  unnamedDefault?: boolean;
}

export const AGENT_USE: PickerUse = { capability: "code-agent" };
export const UTILITY_USE: PickerUse = { capability: "utility", unnamedDefault: true };

/** Whether the profile allows a CLI's own model (null or `default`: its default). */
export function signInAllowed(
  policy: ModelPolicyResponse | null,
  provider: Pick<ProviderInfo, "id" | "models">,
  model: string | null,
  use: PickerUse = AGENT_USE,
): boolean {
  if (!policy) return true;
  const named = model && model !== "default" ? model : null;
  const fallback = use.unnamedDefault ? null : namedDefault(provider.models);
  return profileAllows(
    policy.profile,
    { kind: "sign-in", id: provider.id },
    named,
    use.capability,
    fallback,
  );
}

/** Whether the profile allows a connection's model. */
export function connectionAllowed(
  policy: ModelPolicyResponse | null,
  connectionId: string,
  model: string,
  capability: Capability = "code-agent",
): boolean {
  if (!policy) return true;
  const c = policy.connections.find((x) => x.id === connectionId);
  if (!c) return false;
  return profileAllows(policy.profile, connectionFacts(c), model, capability);
}

/**
 * The providers with only the models the profile allows, but for `keep` (the model chosen now),
 * which stays with the note so a choice is never lost from view.
 */
export function allowedProviders(
  providers: readonly ProviderInfo[],
  policy: ModelPolicyResponse | null,
  keep?: { provider: string; model: string | null | undefined } | null,
  use: PickerUse = AGENT_USE,
): ProviderInfo[] {
  if (!policy) return [...providers];
  return providers.map((p) => ({
    ...p,
    models: p.models.flatMap((m) => {
      if (signInAllowed(policy, p, m.id, use)) return [m];
      if (keep?.provider === p.id && keep.model === m.id) {
        return [{ ...m, description: NOT_ALLOWED_NOTE }];
      }
      return [];
    }),
  }));
}
