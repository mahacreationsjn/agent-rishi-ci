import { AGENT_RISHI_VERSION, deepLinkUrl, desktopLinkScheme } from "@agent-rishi/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  AppWindow,
  Bell,
  Bot,
  Boxes,
  Brain,
  Cpu,
  GitPullRequest,
  ImageIcon,
  Info,
  Keyboard,
  type LucideIcon,
  Mic,
  Plug,
  Server,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Vault,
  Video,
} from "lucide-react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { ExecutionTargetsSettings } from "@/components/settings/execution-targets-settings";
import { MemorySettings } from "@/components/settings/memory";
import { ConnectionSettings } from "@/components/settings/sections-connections";
import {
  AutonomySettings,
  GeneralSettings,
  ProviderSettings,
  UtilitySettings,
} from "@/components/settings/sections-core";
import { DesktopSettings } from "@/components/settings/sections-desktop";
import { GithubSettings } from "@/components/settings/sections-github";
import { ImageSettings } from "@/components/settings/sections-images";
import { NotificationSettings } from "@/components/settings/sections-media";
import { ModelSettings } from "@/components/settings/sections-models";
import { NetworkSettings } from "@/components/settings/sections-network";
import { VaultSettings } from "@/components/settings/sections-vault";
import { VideoSettings } from "@/components/settings/sections-video";
import { VoiceSettings } from "@/components/settings/sections-voice";
import { SettingsSection } from "@/components/settings/settings-ui";
import { TelegramApprovalSettings } from "@/components/settings/telegram-approval-settings";
import { ToolKindSettings } from "@/components/settings/tool-kind-settings";
import { UpdateCheck } from "@/components/settings/update-check";
import { Logo } from "@/components/shell/logo";
import { ShortcutList } from "@/components/shell/shortcuts";
import { Button } from "@/components/ui/button";
import { isMockMode } from "@/lib/api";
import { platform } from "@/lib/platform";
import { useSnapshot } from "@/lib/queries";
import { useDesktopEdition } from "@/lib/use-desktop-edition";
import { cn } from "@/lib/utils";
import { PageHeader } from "./page-header";

function About() {
  // The server's version (the web bundle's constant may be older after a relabelled build).
  const version = useSnapshot().data?.serverVersion ?? AGENT_RISHI_VERSION;
  const edition = useDesktopEdition();
  const copyDesktopLink = async () => {
    const url = deepLinkUrl({ kind: "home" }, desktopLinkScheme(edition?.id));
    if (await platform.writeClipboard(url)) toast.success("Desktop link copied");
    else toast.error("Could not copy desktop link");
  };
  return (
    <SettingsSection title="About">
      {/* A narrow card (a phone, a squeezed column): the logo above the text, which keeps the width. */}
      <div className="@container">
        <div className="flex flex-col items-start gap-3 p-5 @[30rem]:flex-row @[30rem]:items-center @[30rem]:gap-4">
          <Logo className="size-10 @[30rem]:size-12" />
          <div className="min-w-0">
            <div className="text-[15px] font-semibold">
              {edition?.name ?? "Agent Rishi"}{" "}
              <span className="font-mono text-xs font-normal text-muted-foreground">
                v{version}
              </span>
            </div>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              {edition?.summary ??
                "A local-first harness for coding agents. Open source under the MIT license. No accounts, no telemetry."}
            </p>
            {edition && (
              <Button variant="outline" size="sm" className="mt-2" onClick={copyDesktopLink}>
                Copy desktop link
              </Button>
            )}
            <UpdateCheck />
            {isMockMode && (
              <p className="mt-1 text-2xs text-status-waiting">
                Running against the built-in mock server.
              </p>
            )}
          </div>
        </div>
      </div>
    </SettingsSection>
  );
}

const SECTIONS: { id: string; label: string; icon: LucideIcon; render: () => ReactNode }[] = [
  { id: "general", label: "General", icon: Settings2, render: () => <GeneralSettings /> },
  { id: "providers", label: "Providers", icon: Bot, render: () => <ProviderSettings /> },
  {
    id: "autonomy",
    label: "Autonomy",
    icon: ShieldCheck,
    render: () => (
      <>
        <AutonomySettings />
        <ToolKindSettings />
      </>
    ),
  },
  { id: "memory", label: "Memory", icon: Brain, render: () => <MemorySettings /> },
  { id: "vault", label: "Vault", icon: Vault, render: () => <VaultSettings /> },
  {
    id: "connections",
    label: "Connections",
    icon: Plug,
    render: () => <ConnectionSettings />,
  },
  {
    id: "execution-targets",
    label: "Execution targets",
    icon: Server,
    render: () => <ExecutionTargetsSettings />,
  },
  { id: "models", label: "Models", icon: Boxes, render: () => <ModelSettings /> },
  { id: "github", label: "GitHub", icon: GitPullRequest, render: () => <GithubSettings /> },
  { id: "voice", label: "Voice", icon: Mic, render: () => <VoiceSettings /> },
  { id: "images", label: "Image generation", icon: ImageIcon, render: () => <ImageSettings /> },
  { id: "video", label: "Video generation", icon: Video, render: () => <VideoSettings /> },
  { id: "utility", label: "Utility model", icon: Cpu, render: () => <UtilitySettings /> },
  {
    id: "notifications",
    label: "Notifications",
    icon: Bell,
    render: () => (
      <>
        <NotificationSettings />
        <TelegramApprovalSettings />
      </>
    ),
  },
  { id: "network", label: "Network access", icon: Smartphone, render: () => <NetworkSettings /> },
  ...(platform.capabilities.osIntegration
    ? [{ id: "desktop", label: "App", icon: AppWindow, render: () => <DesktopSettings /> }]
    : []),
  { id: "shortcuts", label: "Keyboard shortcuts", icon: Keyboard, render: () => <ShortcutList /> },
  { id: "about", label: "About", icon: Info, render: () => <About /> },
];

/** Settings with a left section nav. */
export function SettingsPage({ section }: { section: string }) {
  const active = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  const navigate = useNavigate();
  return (
    <>
      <PageHeader icon={<Settings2 />} title="Settings" meta={active?.label} />
      {/* Phones: a section picker instead of the side nav. */}
      <div className="shrink-0 border-b border-border px-4 py-2 md:hidden">
        <select
          aria-label="Settings section"
          className="h-10 w-full rounded-lg border border-border bg-background px-3 text-[13px]"
          value={active?.id}
          onChange={(e) =>
            void navigate({ to: "/settings/$section", params: { section: e.target.value } })
          }
          data-testid="settings-section-picker"
        >
          {SECTIONS.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </div>
      <div className="flex min-h-0 flex-1">
        <nav className="hidden w-56 shrink-0 space-y-0.5 border-r border-border p-3 md:block">
          {SECTIONS.map((s) => (
            <Link
              key={s.id}
              to="/settings/$section"
              params={{ section: s.id }}
              className={cn(
                "flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground pointer-coarse:h-10",
                s.id === active?.id && "bg-accent text-foreground",
              )}
            >
              <s.icon className={cn("size-4", s.id === active?.id && "text-primary")} />
              {s.label}
            </Link>
          ))}
          <div className="my-2 h-px bg-border" />
          <Link
            to="/agents"
            className="flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          >
            <SlidersHorizontal className="size-4" /> Agent configuration
          </Link>
          <Link
            to="/setup"
            className="flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] text-muted-foreground hover:bg-accent/60 hover:text-foreground"
          >
            <Sparkles className="size-4" /> First-run setup
          </Link>
        </nav>
        <div className="min-h-0 flex-1 overflow-y-auto scroll-thin">
          <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8 sm:py-8">
            {active?.render()}
          </div>
        </div>
      </div>
    </>
  );
}
