import type {
  AgentRishiDesktopServersApi,
  CreateServerConnectionRequest,
  ServerConnectionKind,
  ServerConnectionRegistry,
  ServerConnectionStatus,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Segmented, SettingsSection } from "@/components/settings/settings-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { platform } from "@/lib/platform";
import { cn } from "@/lib/utils";

const STATUS_META: Record<ServerConnectionStatus, { label: string; className: string }> = {
  connected: {
    label: "Connected",
    className: "border-status-done/30 bg-status-done/10 text-status-done",
  },
  unknown: {
    label: "Not checked",
    className: "border-border bg-muted/50 text-muted-foreground",
  },
  unreachable: {
    label: "Unreachable",
    className: "border-destructive/30 bg-destructive/10 text-destructive",
  },
  auth_failed: {
    label: "Auth failed",
    className: "border-destructive/30 bg-destructive/10 text-destructive",
  },
};

const KIND_LABELS: Record<ServerConnectionKind, string> = {
  local: "Local",
  http: "Remote HTTP",
  ssh: "SSH Tunnel",
  wsl: "WSL2",
};

/**
 * Desktop Remote Server Switcher (Phase 7): connects the Desktop window to the local
 * Agent Rishi Server or a remote/WSL/SSH server. Credentials are stored only in the
 * Desktop OS Keychain and never persisted in `servers.json`.
 */
export function ServerSwitcher({
  serversApi = platform.servers,
}: {
  serversApi?: AgentRishiDesktopServersApi | null;
}) {
  const queryClient = useQueryClient();
  const [showAdd, setShowAdd] = useState(false);
  const [kind, setKind] = useState<"http" | "wsl" | "ssh">("http");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [wslDistro, setWslDistro] = useState("Ubuntu");
  const [wslPort, setWslPort] = useState("4317");
  const [sshHost, setSshHost] = useState("");
  const [sshUser, setSshUser] = useState("");
  const [sshRemotePort, setSshRemotePort] = useState("4317");
  const [credential, setCredential] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const registryQuery = useQuery({
    queryKey: ["desktop", "servers"],
    queryFn: () => {
      if (!serversApi) throw new Error("Desktop server switcher unavailable");
      return serversApi.list();
    },
    enabled: Boolean(serversApi),
    retry: false,
  });

  useEffect(() => {
    if (!serversApi) return;
    return serversApi.onChange((next: ServerConnectionRegistry) => {
      queryClient.setQueryData(["desktop", "servers"], next);
    });
  }, [serversApi, queryClient]);

  const addMutation = useMutation({
    mutationFn: (input: CreateServerConnectionRequest) => {
      if (!serversApi) throw new Error("Desktop server switcher unavailable");
      return serversApi.add(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["desktop", "servers"] });
      setShowAdd(false);
      setName("");
      setUrl("");
      setSshHost("");
      setSshUser("");
      setCredential("");
      setFormError(null);
      toast.success("Server connection added");
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : String(err));
    },
  });

  const testMutation = useMutation({
    mutationFn: (id: string) => {
      if (!serversApi) throw new Error("Desktop server switcher unavailable");
      return serversApi.test(id);
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["desktop", "servers"] });
      if (res.ok) toast.success("Server is reachable");
      else toast.warning(res.error ?? res.status);
    },
  });

  const switchMutation = useMutation({
    mutationFn: (id: string) => {
      if (!serversApi) throw new Error("Desktop server switcher unavailable");
      return serversApi.switchTo(id);
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["desktop", "servers"] });
      if (!res.ok) {
        toast.error("Could not switch server", { description: res.error ?? undefined });
      }
    },
  });

  const removeMutation = useMutation({
    mutationFn: (id: string) => {
      if (!serversApi) throw new Error("Desktop server switcher unavailable");
      return serversApi.remove(id);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["desktop", "servers"] });
      toast.success("Server connection removed");
    },
  });

  if (!serversApi) return null;

  const registry = registryQuery.data;
  const connections = registry?.connections ?? [];
  const activeId = registry?.activeConnectionId ?? "local";

  const handleAddSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!name.trim()) {
      setFormError("Server name is required.");
      return;
    }

    if (kind === "http") {
      if (!url.trim()) {
        setFormError("Server URL is required.");
        return;
      }
      addMutation.mutate({
        name: name.trim(),
        kind: "http",
        url: url.trim(),
        terminalShell: "auto",
        ...(credential.trim() ? { credential: credential.trim() } : {}),
      });
      return;
    }

    if (kind === "wsl") {
      if (!wslDistro.trim()) {
        setFormError("WSL distro is required.");
        return;
      }
      const port = Number.parseInt(wslPort, 10);
      addMutation.mutate({
        name: name.trim(),
        kind: "wsl",
        wsl: {
          distro: wslDistro.trim(),
          username: null,
          remotePort: Number.isFinite(port) && port > 0 ? port : 4317,
        },
        terminalShell: "auto",
        ...(credential.trim() ? { credential: credential.trim() } : {}),
      });
      return;
    }

    if (!sshHost.trim() || !sshUser.trim()) {
      setFormError("SSH host and username are required.");
      return;
    }
    const remotePort = Number.parseInt(sshRemotePort, 10);
    addMutation.mutate({
      name: name.trim(),
      kind: "ssh",
      ssh: {
        host: sshHost.trim(),
        port: 22,
        username: sshUser.trim(),
        identityFile: null,
        remotePort: Number.isFinite(remotePort) && remotePort > 0 ? remotePort : 4317,
        knownHostFingerprint: null,
      },
      terminalShell: "auto",
      ...(credential.trim() ? { credential: credential.trim() } : {}),
    });
  };

  return (
    <SettingsSection
      title="Server connections"
      description="Switch which Agent Rishi Server this desktop window connects to. Credentials are stored in the OS Keychain."
    >
      <div className="flex items-center justify-between gap-3 px-4 py-3.5">
        <div className="text-[12.5px] text-muted-foreground">
          Each server keeps its own projects, execution targets, and Vault.
        </div>
        <Button
          type="button"
          size="sm"
          data-testid="add-server-connection-btn"
          onClick={() => {
            setFormError(null);
            setShowAdd((prev) => !prev);
          }}
        >
          <Plus className="mr-1.5 h-3.5 w-3.5" />
          {showAdd ? "Cancel" : "Add server"}
        </Button>
      </div>

      {showAdd && (
        <form
          onSubmit={handleAddSubmit}
          data-testid="add-server-connection-form"
          className="space-y-3 bg-muted/20 px-4 py-4"
        >
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium">New server connection</span>
            <Segmented<"http" | "wsl" | "ssh">
              value={kind}
              onChange={setKind}
              options={[
                { value: "http", label: "HTTP" },
                { value: "wsl", label: "WSL2" },
                { value: "ssh", label: "SSH" },
              ]}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="srv-conn-name">Name</Label>
              <Input
                id="srv-conn-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Staging Server"
              />
            </div>

            {kind === "http" && (
              <div className="space-y-1">
                <Label htmlFor="srv-conn-url">Server URL</Label>
                <Input
                  id="srv-conn-url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://rishi.internal:4317"
                />
              </div>
            )}

            {kind === "wsl" && (
              <>
                <div className="space-y-1">
                  <Label htmlFor="srv-conn-wsl-distro">WSL distro</Label>
                  <Input
                    id="srv-conn-wsl-distro"
                    value={wslDistro}
                    onChange={(e) => setWslDistro(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="srv-conn-wsl-port">Server port</Label>
                  <Input
                    id="srv-conn-wsl-port"
                    value={wslPort}
                    onChange={(e) => setWslPort(e.target.value)}
                  />
                </div>
              </>
            )}

            {kind === "ssh" && (
              <>
                <div className="space-y-1">
                  <Label htmlFor="srv-conn-ssh-host">SSH host</Label>
                  <Input
                    id="srv-conn-ssh-host"
                    value={sshHost}
                    onChange={(e) => setSshHost(e.target.value)}
                    placeholder="devbox.internal"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="srv-conn-ssh-user">SSH username</Label>
                  <Input
                    id="srv-conn-ssh-user"
                    value={sshUser}
                    onChange={(e) => setSshUser(e.target.value)}
                    placeholder="ubuntu"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="srv-conn-ssh-port">Remote server port</Label>
                  <Input
                    id="srv-conn-ssh-port"
                    value={sshRemotePort}
                    onChange={(e) => setSshRemotePort(e.target.value)}
                  />
                </div>
              </>
            )}

            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="srv-conn-token">Access token / credential (optional)</Label>
              <Input
                id="srv-conn-token"
                type="password"
                value={credential}
                onChange={(e) => setCredential(e.target.value)}
                placeholder="Stored in Desktop OS Keychain"
              />
            </div>
          </div>

          {formError && (
            <div data-testid="server-form-error" className="text-[12px] text-destructive">
              {formError}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setShowAdd(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={addMutation.isPending}>
              {addMutation.isPending ? "Saving..." : "Save server"}
            </Button>
          </div>
        </form>
      )}

      {connections.map((conn) => {
        const isActive = conn.id === activeId;
        const meta = STATUS_META[conn.status];
        return (
          <div
            key={conn.id}
            data-testid={`server-connection-row-${conn.id}`}
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13.5px] font-medium">{conn.name}</span>
                <span className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
                  {KIND_LABELS[conn.kind]}
                </span>
                <span
                  className={cn(
                    "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                    meta.className,
                  )}
                >
                  {meta.label}
                </span>
                {isActive && (
                  <span
                    data-testid={`active-server-badge-${conn.id}`}
                    className="rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary"
                  >
                    Active
                  </span>
                )}
              </div>
              <div className="mt-1 font-mono text-[11.5px] text-muted-foreground">
                {conn.url ??
                  (conn.wsl
                    ? `WSL ${conn.wsl.distro} (port ${conn.wsl.remotePort})`
                    : conn.ssh
                      ? `${conn.ssh.username}@${conn.ssh.host} -> :${conn.ssh.remotePort}`
                      : "")}
              </div>
              {conn.lastError && (
                <div className="mt-1 text-[11.5px] text-destructive">{conn.lastError}</div>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid={`test-server-${conn.id}`}
                disabled={testMutation.isPending}
                onClick={() => testMutation.mutate(conn.id)}
              >
                <RefreshCw className="mr-1 h-3 w-3" />
                Test
              </Button>
              {!isActive && (
                <Button
                  type="button"
                  size="sm"
                  data-testid={`switch-server-${conn.id}`}
                  disabled={switchMutation.isPending}
                  onClick={() => switchMutation.mutate(conn.id)}
                >
                  Connect
                </Button>
              )}
              {!conn.isDefault && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid={`delete-server-${conn.id}`}
                  disabled={removeMutation.isPending}
                  onClick={() => removeMutation.mutate(conn.id)}
                >
                  <Trash2 aria-label={`Delete ${conn.name}`} className="text-destructive" />
                </Button>
              )}
            </div>
          </div>
        );
      })}
    </SettingsSection>
  );
}
