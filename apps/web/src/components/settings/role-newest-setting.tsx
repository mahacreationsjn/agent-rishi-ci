import { type ProviderInfo, type Role, supportsNewest } from "@agent-rishi/contracts";
import { useId } from "react";
import { Switch } from "@/components/ui/switch";
import { useSettings } from "./settings-ui";

/**
 * The **Newest** option beside a role's provider/model picker (Settings -> Providers -> Defaults
 * per role). Offered only when the chosen provider reports a concrete `isDefault` or an alias
 * with `resolvedId` (`supportsNewest`).
 */
export function RoleNewestSetting({
  agentRole,
  label,
  providers,
}: {
  agentRole: Role;
  label: string;
  providers: readonly ProviderInfo[];
}) {
  const switchId = useId();
  const { settings, update } = useSettings();
  const current = settings.providers[agentRole];
  if (current.provider === "auto") return null;
  const provider = providers.find((p) => p.id === current.provider);
  if (!provider) return null;
  const followsAlias = Boolean(current.model && supportsNewest(provider.models, current.model));
  const canFollowDefault = supportsNewest(provider.models, null);
  if (!followsAlias && !canFollowDefault) return null;
  return (
    <div className="mt-1.5 flex items-center gap-2 text-2xs text-muted-foreground">
      <Switch
        id={switchId}
        aria-label={`Follow newest model for ${label}`}
        checked={current.followNewest}
        onCheckedChange={(followNewest) =>
          update({
            providers: {
              [agentRole]: followNewest
                ? { followNewest: true, ...(followsAlias ? {} : { model: null }) }
                : { followNewest: false },
            },
          })
        }
      />
      <label htmlFor={switchId} className="cursor-pointer">
        Newest
      </label>
    </div>
  );
}
