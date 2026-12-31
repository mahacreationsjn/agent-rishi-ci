import type {
  AddCheckoutFolderRequest,
  FolderSyncStatus,
  Project,
  ProjectCheckoutFolderKind,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderGit2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { Segmented, SettingRow, SettingsSection } from "@/components/settings/settings-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useClient } from "@/lib/api";
import { useProjectActions } from "@/lib/project-actions";
import { cn } from "@/lib/utils";

function formatBehindAge(firstBehindAt: string | null): string | null {
  if (!firstBehindAt) return null;
  const elapsed = Date.now() - Date.parse(firstBehindAt);
  if (!Number.isFinite(elapsed) || elapsed < 60_000) return null;
  const days = Math.floor(elapsed / 86_400_000);
  if (days >= 1) return `behind for ${days} ${days === 1 ? "day" : "days"}`;
  const hours = Math.floor(elapsed / 3_600_000);
  if (hours >= 1) return `behind for ${hours} ${hours === 1 ? "hour" : "hours"}`;
  return null;
}

function outcomeTone(outcome: FolderSyncStatus["outcome"]): string {
  if (outcome === "updated" || outcome === "already_current") {
    return "border-status-done/30 bg-status-done/10 text-status-done";
  }
  if (outcome === "skipped") {
    return "border-status-waiting/30 bg-status-waiting/10 text-status-waiting";
  }
  if (outcome === "failed") {
    return "border-destructive/30 bg-destructive/10 text-destructive";
  }
  return "border-border bg-muted/50 text-muted-foreground";
}

function outcomeLabel(outcome: FolderSyncStatus["outcome"]): string {
  switch (outcome) {
    case "updated":
      return "Updated";
    case "already_current":
      return "Current";
    case "skipped":
      return "Left alone";
    case "failed":
      return "Failed";
    default:
      return "Not checked";
  }
}

/**
 * Project page > Settings: keep the project folder's (and user-added local/WSL checkouts')
 * default branch up to date via a strict, hook-free fast-forward only (#167).
 */
export function ProjectFolderSync({ project }: { project: Project }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const { setKeepDefaultBranchUpdated } = useProjectActions();

  const [kind, setKind] = useState<ProjectCheckoutFolderKind>("local");
  const [path, setPath] = useState("");
  const [wslDistro, setWslDistro] = useState("");
  const [wslUser, setWslUser] = useState("");
  const [addError, setAddError] = useState<string | null>(null);

  const queryKey = ["project-folder-sync", project.id];
  const statusQuery = useQuery({
    queryKey,
    queryFn: () => client.folderSync.status(project.id),
    retry: false,
  });

  const syncMutation = useMutation({
    mutationFn: () => client.folderSync.sync(project.id),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
    },
    onError: (err) => {
      toast.error("Couldn't sync checkout folders", {
        description: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const addMutation = useMutation({
    mutationFn: (req: AddCheckoutFolderRequest) => client.folderSync.addFolder(project.id, req),
    onSuccess: () => {
      setPath("");
      setAddError(null);
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => {
      setAddError(err instanceof Error ? err.message : String(err));
    },
  });

  const removeMutation = useMutation({
    mutationFn: (folderId: string) => client.folderSync.removeFolder(project.id, folderId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => {
      toast.error("Couldn't remove folder", {
        description: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const handleAdd = (e: FormEvent) => {
    e.preventDefault();
    setAddError(null);
    const trimmedPath = path.trim();
    if (!trimmedPath) {
      setAddError("Enter a folder path");
      return;
    }
    if (kind === "wsl") {
      const trimmedDistro = wslDistro.trim();
      if (!trimmedDistro) {
        setAddError("Enter a WSL distribution name");
        return;
      }
      addMutation.mutate({
        kind: "wsl",
        path: trimmedPath,
        wslDistro: trimmedDistro,
        ...(wslUser.trim() ? { wslUser: wslUser.trim() } : {}),
      });
    } else {
      addMutation.mutate({ kind: "local", path: trimmedPath });
    }
  };

  const folders = statusQuery.data?.folders ?? [];

  return (
    <SettingsSection
      title="Default branch folders"
      description="Optionally fast-forward the project folder (and any extra checkouts you add) when a pull request merges or during regular sync. Only clean fast-forwards run — hooks, stashes, resets, rebases and forced checkouts never do."
    >
      <SettingRow
        label="Keep the project folder's default branch up to date"
        help={
          project.keepDefaultBranchUpdated
            ? "Runs automatically after merges and regular sync. Leaves dirty or busy folders untouched."
            : "Off. You can still run Sync now below under the same safety rules."
        }
      >
        <Switch
          data-testid="folder-sync-toggle"
          aria-label="Keep the project folder's default branch up to date"
          checked={project.keepDefaultBranchUpdated}
          onCheckedChange={(on) => void setKeepDefaultBranchUpdated(project, on)}
        />
      </SettingRow>

      <SettingRow
        label="Tracked checkout folders"
        help="Each folder is verified to belong to this repository before every sync. An inbox notice appears only if the same folder stays behind for 7 days."
        stacked
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] text-muted-foreground">
              {statusQuery.data?.defaultBranch
                ? `Default branch: ${statusQuery.data.defaultBranch}`
                : "Default branch not set"}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="folder-sync-now"
              disabled={syncMutation.isPending}
              onClick={() => syncMutation.mutate()}
            >
              <RefreshCw
                className={cn("mr-1.5 h-3.5 w-3.5", syncMutation.isPending && "animate-spin")}
              />
              {syncMutation.isPending ? "Syncing..." : "Sync now"}
            </Button>
          </div>

          {statusQuery.isError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
              Couldn't load checkout folder status.
            </div>
          )}

          <div className="divide-y divide-border rounded-lg border border-border">
            {folders.map((folder) => {
              const behindAge = formatBehindAge(folder.firstBehindAt);
              return (
                <div
                  key={folder.folderId}
                  data-testid={folder.isPrimary ? "folder-sync-primary" : "folder-sync-extra"}
                  className="flex flex-wrap items-start justify-between gap-3 px-3 py-2.5 text-[12px]"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate font-mono text-[12px] text-foreground">
                        {folder.path}
                      </span>
                      {folder.kind === "wsl" && (
                        <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          WSL{folder.wslDistro ? `: ${folder.wslDistro}` : ""}
                        </span>
                      )}
                      {folder.isPrimary && (
                        <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          Project folder
                        </span>
                      )}
                      <span
                        className={cn(
                          "inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                          outcomeTone(folder.outcome),
                        )}
                      >
                        {outcomeLabel(folder.outcome)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                      <span>
                        Commit:{" "}
                        <span className="font-mono">{folder.headShortSha ?? "unknown"}</span>
                      </span>
                      <span>
                        Last updated:{" "}
                        {folder.lastUpdatedAt
                          ? new Date(folder.lastUpdatedAt).toLocaleString()
                          : "never"}
                      </span>
                      {folder.message && (
                        <span data-testid="folder-sync-message">{folder.message}</span>
                      )}
                      {behindAge && <span className="text-status-waiting">{behindAge}</span>}
                    </div>
                  </div>

                  {!folder.isPrimary && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove ${folder.path}`}
                      disabled={removeMutation.isPending}
                      onClick={() => removeMutation.mutate(folder.folderId)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  )}
                </div>
              );
            })}
            {folders.length === 0 && !statusQuery.isLoading && (
              <div className="px-3 py-2.5 text-[12px] text-muted-foreground">
                No checkout folders tracked yet.
              </div>
            )}
          </div>

          <form
            onSubmit={handleAdd}
            className="space-y-2 rounded-lg border border-dashed border-border p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-foreground">Add another checkout</span>
              <Segmented<ProjectCheckoutFolderKind>
                value={kind}
                onChange={(v) => {
                  setKind(v);
                  setAddError(null);
                }}
                options={[
                  { value: "local", label: "Local folder" },
                  { value: "wsl", label: "WSL folder" },
                ]}
              />
            </div>

            {kind === "wsl" && (
              <div className="grid gap-2 sm:grid-cols-2">
                <Input
                  placeholder="WSL distribution (e.g. Ubuntu)"
                  aria-label="WSL distribution"
                  data-testid="folder-sync-wsl-distro"
                  value={wslDistro}
                  onChange={(e) => setWslDistro(e.target.value)}
                />
                <Input
                  placeholder="WSL user (optional)"
                  aria-label="WSL user"
                  data-testid="folder-sync-wsl-user"
                  value={wslUser}
                  onChange={(e) => setWslUser(e.target.value)}
                />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="min-w-0 flex-1 font-mono text-[12px]"
                placeholder={kind === "wsl" ? "/home/user/repo" : "C:\\path\\to\\checkout"}
                aria-label="Checkout folder path"
                data-testid="folder-sync-add-path"
                value={path}
                onChange={(e) => setPath(e.target.value)}
              />
              <Button
                type="submit"
                size="sm"
                variant="outline"
                data-testid="folder-sync-add-btn"
                disabled={addMutation.isPending}
              >
                <Plus className="mr-1 h-3.5 w-3.5" />
                Add folder
              </Button>
            </div>

            {addError && (
              <p className="text-[11px] text-destructive" data-testid="folder-sync-add-error">
                {addError}
              </p>
            )}
          </form>
        </div>
      </SettingRow>
    </SettingsSection>
  );
}
