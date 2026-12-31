import type { CliUpdateEntry, CliUpdateMode } from "@agent-rishi/contracts";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useCliUpdateActions, useCliUpdates } from "@/lib/cli-updates";
import { cn } from "@/lib/utils";
import { SettingRow, useSettings } from "./settings-ui";

const CLI_UPDATE_MODE_HELP: Record<CliUpdateMode, string> = {
  auto: "Checks once a day and updates idle user-owned CLIs by itself when they are not running outside Agent Rishi.",
  notify:
    "Checks once a day and when you refresh models, showing newer versions and commands without updating on its own.",
  off: "Stops the daily check and automatic updates. Check now and Update now still work when you press them.",
};

/** Settings -> Providers row for `settings.providers.cliUpdates`. */
export function CliUpdateModeSetting() {
  const { settings, update } = useSettings();
  const { data } = useCliUpdates();
  const { checkNow } = useCliUpdateActions();
  const mode = settings.providers.cliUpdates;
  const checking = data?.checking || checkNow.isPending;

  return (
    <SettingRow label="CLI updates" help={CLI_UPDATE_MODE_HELP[mode]}>
      <div className="flex items-center gap-2">
        <Button
          size="xs"
          variant="ghost"
          onClick={() => checkNow.mutate()}
          disabled={checking}
          data-testid="cli-updates-check-now"
        >
          <RefreshCw className={cn("size-3.5", checking && "animate-spin")} /> Check now
        </Button>
        <Select
          value={mode}
          onValueChange={(v) => update({ providers: { cliUpdates: v as CliUpdateMode } })}
        >
          <SelectTrigger size="sm" className="w-44" data-testid="cli-updates-mode">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">Update by itself</SelectItem>
            <SelectItem value="notify">Tell me</SelectItem>
            <SelectItem value="off">Off</SelectItem>
          </SelectContent>
        </Select>
      </div>
    </SettingRow>
  );
}

/** Inline CLI version, update action, manual command, outcome and WSL/SSH versions for one row. */
export function ProviderCliUpdateInfo({
  entry,
  onUpdate,
  updating,
}: {
  entry: CliUpdateEntry | undefined;
  onUpdate: (providerId: string) => void;
  updating: boolean;
}) {
  if (!entry) return null;
  const busy =
    updating ||
    entry.state === "updating" ||
    entry.state === "verifying" ||
    entry.state === "rolling_back";
  const showUpdateButton =
    entry.installed && entry.canAutoUpdate && (entry.updateAvailable || !entry.canCheckLatest);

  return (
    <div
      className="mt-1 space-y-0.5 text-2xs text-muted-foreground"
      data-testid={`cli-update-${entry.providerId}`}
    >
      {entry.installed && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono">
            {entry.currentVersion ?? "unknown version"}
            {entry.updateAvailable && entry.latestVersion ? ` -> ${entry.latestVersion}` : ""}
          </span>
          {!entry.canCheckLatest && <span>(no registry feed)</span>}
          {showUpdateButton && (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => onUpdate(entry.providerId)}
              data-testid={`cli-update-now-${entry.providerId}`}
            >
              {busy ? "Updating..." : "Update now"}
            </Button>
          )}
        </div>
      )}
      {entry.installed && !entry.canAutoUpdate && (
        <div className="space-y-0.5">
          <div>
            {entry.ownershipReason ?? "Not managed by Agent Rishi"}
            {entry.updateCommand ? (
              <>
                {" · Run "}
                <code className="font-mono text-foreground">{entry.updateCommand}</code>
              </>
            ) : null}
          </div>
          {entry.executablePath && (
            <div className="break-all">
              Found <code className="font-mono text-foreground">{entry.executablePath}</code>
            </div>
          )}
        </div>
      )}
      {entry.verificationPending && (
        <div className="text-status-waiting">Verification pending; will check again later.</div>
      )}
      {entry.skippedVersions.length > 0 && (
        <div className="text-status-waiting">
          Skipped broken {entry.skippedVersions.length === 1 ? "version" : "versions"}:{" "}
          <span className="font-mono">{entry.skippedVersions.join(", ")}</span>
        </div>
      )}
      {entry.lastResult && (
        <div
          className={cn(
            entry.state === "failed" || entry.state === "rolled_back"
              ? "text-status-failed"
              : entry.state === "unverified"
                ? "text-status-waiting"
                : entry.state === "updated"
                  ? "text-status-done"
                  : undefined,
          )}
        >
          {entry.lastResult}
        </div>
      )}
      {entry.remoteVersions.length > 0 && (
        <div data-testid={`cli-remote-versions-${entry.providerId}`}>
          Remote:{" "}
          {entry.remoteVersions
            .map((r) => `${r.targetName} (${r.kind.toUpperCase()}): ${r.version ?? "unknown"}`)
            .join(" · ")}
        </div>
      )}
    </div>
  );
}
