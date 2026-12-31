import { type ProviderInfo, type Role, supportsNewest } from "@agent-rishi/contracts";
import { useId } from "react";
import { PickerFooterChoice } from "@/components/composer/model-picker/footer";
import { ModelPicker } from "@/components/composer/model-picker/model-picker";
import { Switch } from "@/components/ui/switch";
import { SettingRow, useSettings } from "./settings-ui";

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

/** One role's provider/model picker row with its optional **Newest** toggle. */
export function RoleDefaultRow({
  agentRole,
  label,
  help,
  providers,
}: {
  agentRole: Role;
  label: string;
  help: string;
  providers: ProviderInfo[];
}) {
  const { settings, update } = useSettings();
  const current = settings.providers[agentRole];
  const auto = current.provider === "auto";
  return (
    <SettingRow label={label} help={help}>
      <div className="flex flex-col items-end">
        <div className="rounded-lg border border-border px-1 py-0.5">
          <ModelPicker
            providers={providers}
            align="end"
            placeholder="Auto"
            value={
              auto
                ? null
                : { provider: current.provider, model: current.model, effort: current.effort }
            }
            onChange={(next) => {
              const provider = providers.find((p) => p.id === next.provider);
              const canFollow = Boolean(provider && supportsNewest(provider.models, next.model));
              update({
                providers: {
                  [agentRole]:
                    current.followNewest && !canFollow ? { ...next, followNewest: false } : next,
                },
              });
            }}
            footer={(close) => (
              <PickerFooterChoice
                active={auto}
                onClick={() => {
                  update({
                    providers: {
                      [agentRole]: {
                        provider: "auto",
                        model: null,
                        effort: null,
                        followNewest: false,
                      },
                    },
                  });
                  close();
                }}
              >
                Auto: the first ready provider and its default model
              </PickerFooterChoice>
            )}
          />
        </div>
        <RoleNewestSetting agentRole={agentRole} label={label} providers={providers} />
      </div>
    </SettingRow>
  );
}
