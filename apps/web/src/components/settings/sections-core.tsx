import type { Role } from "@agent-rishi/contracts";
import { ProviderMark } from "@/components/common/bits";
import { NumberField } from "@/components/common/number-field";
import { PickerFooterChoice } from "@/components/composer/model-picker/footer";
import { providerAvailability } from "@/components/composer/model-picker/logic";
import { ModelPicker } from "@/components/composer/model-picker/model-picker";
import { KillSwitchButton } from "@/components/factory/kill-switch";
import { AUTONOMY } from "@/components/thread/autonomy";
import { Switch } from "@/components/ui/switch";
import { useCliUpdateActions, useCliUpdates } from "@/lib/cli-updates";
import { UTILITY_USE } from "@/lib/model-policy";
import { useSetupStatus, useSnapshotData } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { type ThemePreference, useThemeStore } from "@/stores/theme";
import { AgentEnvironmentSettings } from "./agent-environment";
import { AgentSandboxSettings } from "./agent-sandbox";
import { CliUpdateModeSetting, ProviderCliUpdateInfo } from "./cli-updates";
import { CustomModelSettings } from "./custom-models";
import { ModelVisibilitySettings } from "./model-visibility";
import { ProviderHistorySettings } from "./provider-history";
import { RoleNewestSetting } from "./role-newest-setting";
import { RoutingSettings } from "./routing-settings";
import { Segmented, SettingRow, SettingsSection, useSettings } from "./settings-ui";
import { TokenSaverSettingsSection } from "./token-saver";
import { UpdateModeSetting } from "./update-mode";

export function GeneralSettings() {
  const { settings, update } = useSettings();
  const preference = useThemeStore((s) => s.preference);
  const setPreference = useThemeStore((s) => s.setPreference);
  return (
    <>
      <SettingsSection title="Appearance">
        <SettingRow label="Theme" help="Dark is the default; light mirrors it.">
          <Segmented<ThemePreference>
            value={preference}
            onChange={(v) => {
              setPreference(v);
              update({ appearance: { theme: v } });
            }}
            options={[
              { value: "dark", label: "Dark" },
              { value: "light", label: "Light" },
              { value: "system", label: "System" },
            ]}
          />
        </SettingRow>
      </SettingsSection>
      <SettingsSection
        title="Follow-up prompts"
        description="Suggested next prompts appear as chips when a turn completes."
      >
        <SettingRow label="Show follow-up chips">
          <Switch
            aria-label="Show follow-up chips"
            checked={settings.followups.enabled}
            onCheckedChange={(v) => update({ followups: { enabled: v } })}
          />
        </SettingRow>
        <SettingRow
          label="Send on click"
          help="Off: a click fills the composer so you can edit first."
        >
          <Switch
            aria-label="Send on click"
            checked={settings.followups.sendOnClick}
            onCheckedChange={(v) => update({ followups: { sendOnClick: v } })}
          />
        </SettingRow>
      </SettingsSection>
      <SettingsSection
        title="Agent sessions"
        description="What Agent Rishi does by itself to keep agent sessions going."
      >
        <SettingRow
          label="Pass on pull request feedback"
          help="In sessions you start, tells the agent when its pull request's checks fail, a reviewer requests changes or it has merge conflicts. Once per commit, up to three times per pull request. The project manager follows up on work it started."
        >
          <Switch
            aria-label="Pass on pull request feedback"
            checked={settings.sessions.prFeedback}
            onCheckedChange={(v) => update({ sessions: { prFeedback: v } })}
          />
        </SettingRow>
        <SettingRow
          label="Retry after passing failures"
          help="When a turn fails because the API was overloaded or the connection dropped, continue after 20 s, 90 s and 5 min; after a usage limit, continue once it resets. Applies to every agent session."
        >
          <Switch
            aria-label="Retry after passing failures"
            checked={settings.sessions.autoRetry}
            onCheckedChange={(v) => update({ sessions: { autoRetry: v } })}
          />
        </SettingRow>
        <SettingRow
          label="Compact long conversations"
          help="When a conversation fills 72% of the model's context, compact it before its next message is sent. Applies to every session, the orchestrator's and project managers' too, where the provider can compact on demand. Off: only the provider's own automatic compaction."
        >
          <Switch
            aria-label="Compact long conversations"
            checked={settings.sessions.compactWhenFull}
            onCheckedChange={(v) => update({ sessions: { compactWhenFull: v } })}
          />
        </SettingRow>
      </SettingsSection>
      <TokenSaverSettingsSection />
      <AgentEnvironmentSettings />
      <AgentSandboxSettings />
      <SettingsSection title="Background work">
        <SettingRow
          label="Automations"
          help="Master switch. Each automation is still off until you enable it."
        >
          <Switch
            aria-label="Automations"
            checked={settings.automations.enabled}
            onCheckedChange={(v) => update({ automations: { enabled: v } })}
          />
        </SettingRow>
        <SettingRow
          label="Global factory kill switch"
          help={
            settings.factory.killSwitch
              ? "On: no project's factory loop runs."
              : "Stops every project's factory loop and all factory sessions at once."
          }
        >
          <KillSwitchButton scope="global" on={settings.factory.killSwitch} size="xs" />
        </SettingRow>
        <UpdateModeSetting />
      </SettingsSection>
      <SettingsSection
        title="Worktrees"
        description="Archiving a session removes its worktree unless it has uncommitted changes. Branches and checkpoints are kept, and a cleaned-up worktree is recreated when you message the session again."
      >
        <SettingRow
          label="Clean up inactive worktrees"
          help="Skips sessions with an open pull request and worktrees with uncommitted changes."
        >
          <Switch
            aria-label="Clean up inactive worktrees"
            checked={settings.worktrees.cleanup}
            onCheckedChange={(v) => update({ worktrees: { cleanup: v } })}
          />
        </SettingRow>
        <SettingRow label="Inactive for" help="Days without activity before cleanup.">
          <div className="flex items-baseline gap-2 text-xs text-muted-foreground">
            <NumberField
              min={1}
              max={365}
              aria-label="Days before cleanup"
              disabled={!settings.worktrees.cleanup}
              value={settings.worktrees.afterDays}
              onChange={(afterDays) => update({ worktrees: { afterDays } })}
              wrapperClassName="w-20"
              className="h-8 text-xs"
            />
            days
          </div>
        </SettingRow>
      </SettingsSection>
    </>
  );
}

const roles: { role: Role; label: string; help: string }[] = [
  { role: "orchestrator", label: "Orchestrator", help: "Your front door across projects." },
  { role: "pm", label: "Project managers", help: "Triage, planning and follow-up per project." },
  { role: "agent", label: "Agent sessions", help: "Default for new coding sessions." },
];

export function ProviderSettings() {
  const { settings, update } = useSettings();
  const providers = useSnapshotData((s) => s.runner.providers, []);
  // The same checks as the setup checklist, so the two screens never disagree.
  const checks = useSetupStatus({ staleTime: 60_000 }).data?.checks;
  const cliUpdates = useCliUpdates().data;
  const { updateOne } = useCliUpdateActions();
  const cliById = new Map(cliUpdates?.entries.map((e) => [e.providerId, e]));
  return (
    <>
      <SettingsSection
        title="Installed providers"
        description="Detected on this machine and reused with their own logins."
      >
        <CliUpdateModeSetting />
        {providers.map((p) => {
          const availability = providerAvailability(p.id, checks);
          const cliEntry = cliById.get(p.id);
          return (
            <SettingRow
              key={p.id}
              label={p.displayName}
              help={
                <>
                  <span>
                    {availability.ready
                      ? `${p.models.length} models · ${Object.entries(p.capabilities).filter(([, v]) => v).length} capabilities`
                      : (availability.detail ?? "")}
                  </span>
                  <ProviderCliUpdateInfo
                    entry={cliEntry}
                    onUpdate={(id) => updateOne.mutate(id)}
                    updating={updateOne.isPending && updateOne.variables === p.id}
                  />
                </>
              }
            >
              <div className="flex items-center gap-2">
                <ProviderMark provider={p.id} className="size-5" />
                <span
                  className={cn(
                    "rounded-full px-2 py-0.5 text-2xs",
                    availability.ready
                      ? "bg-status-done/12 text-status-done"
                      : "bg-status-waiting/12 text-status-waiting",
                  )}
                >
                  {availability.ready ? "Ready" : availability.reason}
                </span>
              </div>
            </SettingRow>
          );
        })}
      </SettingsSection>
      <SettingsSection
        title="Defaults per role"
        description="Each role can run on any provider. When a provider marks a default or alias target, turn on Newest to follow it for new sessions (running sessions keep their model, and it moves on if the model in use disappears). It follows automatically only on a CLI's own sign-in without a cost increase; API-key connections and free-to-paid or unknown-cost moves only offer the change in the Inbox. Model profiles, project defaults, routing and budgets decide first, and each WSL/SSH target uses its own model list. Changing the provider of the orchestrator or of project managers starts a fresh conversation for them on their next message."
      >
        {roles.map(({ role, label, help }) => {
          const current = settings.providers[role];
          const auto = current.provider === "auto";
          return (
            <SettingRow key={role} label={label} help={help}>
              <div className="flex flex-col items-end">
                <div className="rounded-lg border border-border px-1 py-0.5">
                  <ModelPicker
                    providers={providers}
                    align="end"
                    placeholder="Auto"
                    value={
                      auto
                        ? null
                        : {
                            provider: current.provider,
                            model: current.model,
                            effort: current.effort,
                          }
                    }
                    onChange={(next) => update({ providers: { [role]: next } })}
                    footer={(close) => (
                      <PickerFooterChoice
                        active={auto}
                        onClick={() => {
                          update({
                            providers: {
                              [role]: {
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
                <RoleNewestSetting agentRole={role} label={label} providers={providers} />
              </div>
            </SettingRow>
          );
        })}
        <SettingRow
          label="Switch provider automatically when a limit is hit"
          help="When the orchestrator's or a project manager's provider reaches its usage limit, Agent Rishi moves them to another ready provider, sends your message again and says so in their chat and the inbox. They move back once the limit has reset. They also move when the provider can't run them (signed out, too old, or it refuses the model), and then stay until you choose another one here. An agent whose project runs on a WSL or SSH target starts on another ready provider when its own can't run there. Off: the turn fails and waits for you."
        >
          <Switch
            aria-label="Switch provider automatically when a limit is hit"
            checked={settings.providers.autoSwitchOnLimit}
            onCheckedChange={(v) => update({ providers: { autoSwitchOnLimit: v } })}
          />
        </SettingRow>
      </SettingsSection>
      <RoutingSettings />
      <ModelVisibilitySettings />
      <CustomModelSettings />
      <ProviderHistorySettings />
    </>
  );
}

export function AutonomySettings() {
  const { settings, update } = useSettings();
  return (
    <SettingsSection
      title="Default permissions"
      description="From Read-only to Full, mapped onto each provider's native enforcement. Override per project, per session and per automation."
    >
      <div className="grid gap-2 p-3">
        {(Object.keys(AUTONOMY) as (keyof typeof AUTONOMY)[]).map((level) => {
          const a = AUTONOMY[level];
          const active = settings.autonomy.default === level;
          return (
            <button
              key={level}
              type="button"
              onClick={() => update({ autonomy: { default: level } })}
              className={cn(
                "flex items-start gap-3 rounded-lg border p-3 text-left transition-colors",
                active ? "border-primary/50 bg-primary/[0.06]" : "border-border hover:bg-accent/40",
              )}
            >
              <a.icon className={cn("mt-0.5 size-4", a.tone)} />
              <span>
                <span className="block text-[13.5px] font-medium">
                  {a.label}
                  {level === "auto" && (
                    <span className="ml-2 text-2xs font-normal text-muted-foreground">
                      recommended
                    </span>
                  )}
                </span>
                <span className="block text-2xs text-muted-foreground">{a.description}</span>
              </span>
            </button>
          );
        })}
      </div>
      <SettingRow
        label="Risky actions"
        help="Writes outside the worktree, force pushes, deleting branches, global installs, unlisted network hosts and secrets access always go to your inbox in Auto."
      >
        <span className="text-2xs text-muted-foreground">Always ask</span>
      </SettingRow>
    </SettingsSection>
  );
}

export function UtilitySettings() {
  const { settings, update } = useSettings();
  const providers = useSnapshotData((s) => s.runner.providers, []);
  const jobs = [
    ["followups", "Follow-up suggestions", "When the agent didn't suggest any itself."],
    ["sessionTitles", "Session titles", "Short titles from the first message."],
    ["noticeSummaries", "Notice summaries", "One-line summaries in PM wake-ups."],
    [
      "handoffSummaries",
      "Handoff summaries",
      "What a session did, in the brief of a handoff. Off: its last replies.",
    ],
  ] as const;
  const utilityAuto = settings.utilityModel.provider === "auto";
  return (
    <SettingsSection
      title="Utility model"
      description="One small, cheap model for side jobs. Runs through an installed provider, no extra API key. It also writes read-aloud TL;DRs, chosen in Voice."
    >
      <SettingRow label="Model">
        <div className="rounded-lg border border-border px-1 py-0.5">
          <ModelPicker
            providers={providers}
            align="end"
            effort={false}
            use={UTILITY_USE}
            placeholder="Auto (smallest available)"
            value={
              utilityAuto
                ? null
                : {
                    provider: settings.utilityModel.provider,
                    model: settings.utilityModel.model,
                    effort: null,
                  }
            }
            onChange={(next) =>
              update({ utilityModel: { provider: next.provider, model: next.model } })
            }
            footer={(close) => (
              <PickerFooterChoice
                active={utilityAuto}
                onClick={() => {
                  update({ utilityModel: { provider: "auto", model: null } });
                  close();
                }}
              >
                Auto: the smallest available model
              </PickerFooterChoice>
            )}
          />
        </div>
      </SettingRow>
      {jobs.map(([key, label, help]) => (
        <SettingRow key={key} label={label} help={help}>
          <Switch
            aria-label={label}
            checked={settings.utilityModel.jobs[key]}
            onCheckedChange={(v) => update({ utilityModel: { jobs: { [key]: v } } })}
          />
        </SettingRow>
      ))}
    </SettingsSection>
  );
}
