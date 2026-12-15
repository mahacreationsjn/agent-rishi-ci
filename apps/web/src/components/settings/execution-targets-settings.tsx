import type {
  CreateExecutionTargetRequest,
  ExecutionTarget,
  ExecutionTargetKind,
  ExecutionTargetState,
  RuntimeSandboxCapability,
  UpdateExecutionTargetRequest,
  VaultItem,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Segmented, SettingsSection } from "@/components/settings/settings-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useClient } from "@/lib/api";
import { cn } from "@/lib/utils";

const KIND_LABELS: Record<ExecutionTargetKind, string> = {
  local: "Local",
  docker: "Docker",
  wsl: "WSL",
  ssh: "SSH",
};

const STATE_META: Record<ExecutionTargetState, { label: string; className: string }> = {
  ready: {
    label: "Ready",
    className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  degraded: {
    label: "Degraded",
    className: "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
  },
  unreachable: {
    label: "Unreachable",
    className: "border-destructive/30 bg-destructive/10 text-destructive",
  },
  misconfigured: {
    label: "Misconfigured",
    className: "border-destructive/30 bg-destructive/10 text-destructive",
  },
  unsupported: {
    label: "Unsupported",
    className: "border-destructive/30 bg-destructive/10 text-destructive",
  },
};

function CapabilitySummary({ cap }: { cap: RuntimeSandboxCapability | null }) {
  const fs = cap ? cap.isolationLevel : "Not probed";
  const net = cap?.network ? cap.network.mode : "Not probed";
  const proc = cap?.process ? cap.process.level : "Not probed";
  return (
    <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]" data-testid="target-capability-badges">
      <span className="rounded border border-border bg-muted/40 px-2 py-0.5">
        Filesystem: <span className="font-mono">{fs}</span>
      </span>
      <span className="rounded border border-border bg-muted/40 px-2 py-0.5">
        Network: <span className="font-mono">{net}</span>
      </span>
      <span className="rounded border border-border bg-muted/40 px-2 py-0.5">
        Process: <span className="font-mono">{proc}</span>
      </span>
    </div>
  );
}

interface TargetFormState {
  kind: "wsl" | "ssh";
  name: string;
  workspaceRoot: string;
  wslDistro: string;
  wslUsername: string;
  wslRunnerBinary: string;
  sshHost: string;
  sshPort: string;
  sshUsername: string;
  sshIdentityFile: string;
  sshKnownHostFingerprint: string;
  sshRunnerBinary: string;
  vaultSecretId: string;
}

const DEFAULT_FORM: TargetFormState = {
  kind: "wsl",
  name: "",
  workspaceRoot: "",
  wslDistro: "Ubuntu",
  wslUsername: "",
  wslRunnerBinary: "agent-rishi",
  sshHost: "",
  sshPort: "22",
  sshUsername: "",
  sshIdentityFile: "",
  sshKnownHostFingerprint: "",
  sshRunnerBinary: "agent-rishi",
  vaultSecretId: "",
};

function formFromTarget(target: ExecutionTarget): TargetFormState {
  return {
    kind: target.kind === "ssh" ? "ssh" : "wsl",
    name: target.name,
    workspaceRoot: target.workspaceRoot,
    wslDistro: target.wsl?.distro ?? "Ubuntu",
    wslUsername: target.wsl?.username ?? "",
    wslRunnerBinary: target.wsl?.runnerBinary ?? "agent-rishi",
    sshHost: target.ssh?.host ?? "",
    sshPort: String(target.ssh?.port ?? 22),
    sshUsername: target.ssh?.username ?? "",
    sshIdentityFile: target.ssh?.identityFile ?? "",
    sshKnownHostFingerprint: target.ssh?.knownHostFingerprint ?? "",
    sshRunnerBinary: target.ssh?.runnerBinary ?? "agent-rishi",
    vaultSecretId: target.vaultSecretId ?? "",
  };
}

/**
 * Settings > Execution targets: manage execution targets registered on this Agent Rishi
 * Server (`Local`, `Docker`, `WSL`, `SSH`), inspect their probed isolation capabilities,
 * and link SSH credentials via Server Vault IDs (never raw secrets).
 */
export function ExecutionTargetsSettings() {
  const client = useClient();
  const queryClient = useQueryClient();

  const [showCreate, setShowCreate] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<TargetFormState>(DEFAULT_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [discoveredDistros, setDiscoveredDistros] = useState<
    Array<{ name: string; state: string; version: number; isDefault: boolean }>
  >([]);
  const [pendingFingerprint, setPendingFingerprint] = useState<{
    fingerprint: string;
    keyType: string | null;
  } | null>(null);

  const targetsQuery = useQuery({
    queryKey: ["execution", "targets"],
    queryFn: () => client.executionTargets(),
    retry: false,
  });

  const vaultQuery = useQuery({
    queryKey: ["vault", "items"],
    queryFn: () => client.vault.items(),
    retry: false,
  });

  const createMutation = useMutation({
    mutationFn: (input: CreateExecutionTargetRequest) => client.createExecutionTarget(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["execution", "targets"] });
      setShowCreate(false);
      setForm(DEFAULT_FORM);
      setFormError(null);
      toast.success("Execution target added");
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : String(err));
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateExecutionTargetRequest }) =>
      client.updateExecutionTarget(id, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["execution", "targets"] });
      setEditingId(null);
      setFormError(null);
      toast.success("Execution target updated");
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : String(err));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => client.deleteExecutionTarget(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["execution", "targets"] });
      toast.success("Execution target deleted");
    },
    onError: (err) => {
      toast.error("Could not delete execution target", {
        description: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const testMutation = useMutation({
    mutationFn: (id: string) => client.testExecutionTarget(id),
    onSuccess: (res) => {
      queryClient.setQueryData(
        ["execution", "targets"],
        (prev: { targets: ExecutionTarget[] } | undefined) =>
          prev
            ? { targets: prev.targets.map((t) => (t.id === res.target.id ? res.target : t)) }
            : { targets: [res.target] },
      );
      if (res.ok) {
        toast.success(`${res.target.name} probe passed`);
      } else {
        toast.warning(`${res.target.name}: ${res.reason ?? res.target.state}`);
      }
    },
    onError: (err) => {
      toast.error("Target probe failed", {
        description: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const discoverWslMutation = useMutation({
    mutationFn: () => client.discoverWslDistros(),
    onSuccess: (res) => {
      if (!res.supported) {
        setDiscoveredDistros([]);
        toast.info(res.reason ?? "WSL discovery is unavailable on this host");
        return;
      }
      setDiscoveredDistros(res.distros);
    },
    onError: (err) => {
      toast.error("WSL discovery failed", {
        description: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const scanFingerprintMutation = useMutation({
    mutationFn: () => {
      const port = Number.parseInt(form.sshPort, 10);
      return client.scanSshFingerprint({
        host: form.sshHost.trim(),
        port: Number.isFinite(port) && port > 0 ? port : 22,
      });
    },
    onSuccess: (res) => {
      if (!res.ok || !res.fingerprint) {
        setPendingFingerprint(null);
        setFormError(res.error ?? "Could not scan SSH host key");
        return;
      }
      setFormError(null);
      setPendingFingerprint({ fingerprint: res.fingerprint, keyType: res.keyType });
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : String(err));
    },
  });

  const targets = targetsQuery.data?.targets ?? [];
  const vaultItems: VaultItem[] = vaultQuery.data ?? [];

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!form.name.trim() || !form.workspaceRoot.trim()) {
      setFormError("Name and workspace root are required.");
      return;
    }

    if (form.kind === "wsl") {
      if (!form.wslDistro.trim()) {
        setFormError("WSL distro is required.");
        return;
      }
      createMutation.mutate({
        name: form.name.trim(),
        kind: "wsl",
        workspaceRoot: form.workspaceRoot.trim(),
        wsl: {
          distro: form.wslDistro.trim(),
          username: form.wslUsername.trim() || null,
          runnerBinary: form.wslRunnerBinary.trim() || "agent-rishi",
        },
      });
      return;
    }

    if (!form.sshHost.trim() || !form.sshUsername.trim()) {
      setFormError("SSH host and username are required.");
      return;
    }
    const parsedPort = Number.parseInt(form.sshPort, 10);
    createMutation.mutate({
      name: form.name.trim(),
      kind: "ssh",
      workspaceRoot: form.workspaceRoot.trim(),
      ssh: {
        host: form.sshHost.trim(),
        port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 22,
        username: form.sshUsername.trim(),
        identityFile: form.sshIdentityFile.trim() || null,
        knownHostFingerprint: form.sshKnownHostFingerprint.trim() || null,
        runnerBinary: form.sshRunnerBinary.trim() || "agent-rishi",
      },
      vaultSecretId: form.vaultSecretId || null,
    });
  };

  const handleEditSubmit = (e: React.FormEvent, target: ExecutionTarget) => {
    e.preventDefault();
    setFormError(null);
    const patch: UpdateExecutionTargetRequest = {
      workspaceRoot: form.workspaceRoot.trim(),
      ...(target.isBuiltin ? {} : { name: form.name.trim() }),
    };

    if (target.kind === "wsl") {
      patch.wsl = {
        distro: form.wslDistro.trim(),
        username: form.wslUsername.trim() || null,
        runnerBinary: form.wslRunnerBinary.trim() || "agent-rishi",
      };
    } else if (target.kind === "ssh") {
      const parsedPort = Number.parseInt(form.sshPort, 10);
      patch.ssh = {
        host: form.sshHost.trim(),
        port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 22,
        username: form.sshUsername.trim(),
        identityFile: form.sshIdentityFile.trim() || null,
        knownHostFingerprint: form.sshKnownHostFingerprint.trim() || null,
        runnerBinary: form.sshRunnerBinary.trim() || "agent-rishi",
      };
      patch.vaultSecretId = form.vaultSecretId || null;
    }

    updateMutation.mutate({ id: target.id, patch });
  };

  return (
    <SettingsSection
      title="Execution targets"
      description="Register and test the places where this server can run sessions. A WSL or SSH target needs the Agent Rishi CLI, git and the agents' CLIs installed and signed in there."
    >
      <div className="flex items-center justify-between gap-3 px-4 py-3.5">
        <div className="text-[12.5px] text-muted-foreground">
          Each project selects an execution target independently. Built-in targets cannot be
          deleted.
        </div>
        <Button
          type="button"
          size="sm"
          data-testid="add-execution-target-btn"
          onClick={() => {
            setEditingId(null);
            setForm(DEFAULT_FORM);
            setFormError(null);
            setShowCreate((prev) => !prev);
          }}
        >
          <Plus className="mr-1.5 h-3.5 w-3.5" />
          {showCreate ? "Cancel" : "Add target"}
        </Button>
      </div>

      {showCreate && (
        <form
          onSubmit={handleCreateSubmit}
          data-testid="create-target-form"
          className="space-y-3 bg-muted/20 px-4 py-4"
        >
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium">New execution target</span>
            <Segmented<"wsl" | "ssh">
              value={form.kind}
              onChange={(kind) => setForm((f) => ({ ...f, kind }))}
              options={[
                { value: "wsl", label: "WSL" },
                { value: "ssh", label: "SSH" },
              ]}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="new-target-name">Name</Label>
              <Input
                id="new-target-name"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder={form.kind === "wsl" ? "WSL2 Ubuntu" : "Remote SSH Runner"}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="new-target-root">Workspace root</Label>
              <Input
                id="new-target-root"
                value={form.workspaceRoot}
                onChange={(e) => setForm((f) => ({ ...f, workspaceRoot: e.target.value }))}
                placeholder="/home/ubuntu/workspaces"
              />
            </div>
          </div>

          {form.kind === "wsl" ? (
            <div className="space-y-2">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="new-wsl-distro">Distro</Label>
                    <button
                      type="button"
                      data-testid="discover-wsl-btn"
                      disabled={discoverWslMutation.isPending}
                      onClick={() => discoverWslMutation.mutate()}
                      className="text-[11px] text-primary hover:underline disabled:opacity-50"
                    >
                      {discoverWslMutation.isPending ? "Scanning..." : "Discover distros"}
                    </button>
                  </div>
                  <Input
                    id="new-wsl-distro"
                    value={form.wslDistro}
                    onChange={(e) => setForm((f) => ({ ...f, wslDistro: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="new-wsl-user">Linux user (optional)</Label>
                  <Input
                    id="new-wsl-user"
                    value={form.wslUsername}
                    onChange={(e) => setForm((f) => ({ ...f, wslUsername: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="new-wsl-binary">Runner binary</Label>
                  <Input
                    id="new-wsl-binary"
                    value={form.wslRunnerBinary}
                    onChange={(e) => setForm((f) => ({ ...f, wslRunnerBinary: e.target.value }))}
                  />
                </div>
              </div>
              {discoveredDistros.length > 0 && (
                <div className="flex flex-wrap gap-1.5" data-testid="discovered-wsl-distros">
                  {discoveredDistros.map((d) => (
                    <button
                      key={d.name}
                      type="button"
                      data-testid={`wsl-distro-chip-${d.name}`}
                      onClick={() => setForm((f) => ({ ...f, wslDistro: d.name }))}
                      className="rounded border border-border bg-background px-2 py-0.5 text-[11px] hover:border-primary"
                    >
                      {d.name} ({d.state})
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="new-ssh-host">Host</Label>
                <Input
                  id="new-ssh-host"
                  value={form.sshHost}
                  onChange={(e) => setForm((f) => ({ ...f, sshHost: e.target.value }))}
                  placeholder="runner.internal"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="new-ssh-port">Port</Label>
                <Input
                  id="new-ssh-port"
                  value={form.sshPort}
                  onChange={(e) => setForm((f) => ({ ...f, sshPort: e.target.value }))}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="new-ssh-user">Username</Label>
                <Input
                  id="new-ssh-user"
                  value={form.sshUsername}
                  onChange={(e) => setForm((f) => ({ ...f, sshUsername: e.target.value }))}
                  placeholder="rishi"
                />
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <Label htmlFor="new-ssh-fingerprint">Known host fingerprint</Label>
                  <button
                    type="button"
                    data-testid="scan-ssh-fingerprint-btn"
                    disabled={!form.sshHost.trim() || scanFingerprintMutation.isPending}
                    onClick={() => scanFingerprintMutation.mutate()}
                    className="text-[11px] text-primary hover:underline disabled:opacity-50"
                  >
                    {scanFingerprintMutation.isPending ? "Scanning..." : "Scan fingerprint"}
                  </button>
                </div>
                <Input
                  id="new-ssh-fingerprint"
                  value={form.sshKnownHostFingerprint}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, sshKnownHostFingerprint: e.target.value }))
                  }
                  placeholder="SHA256:..."
                />
                {pendingFingerprint && (
                  <div
                    data-testid="pending-ssh-fingerprint"
                    className="mt-1 flex items-center justify-between gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px]"
                  >
                    <span className="truncate font-mono">
                      {pendingFingerprint.fingerprint}
                      {pendingFingerprint.keyType ? ` (${pendingFingerprint.keyType})` : ""}
                    </span>
                    <button
                      type="button"
                      data-testid="confirm-ssh-fingerprint-btn"
                      onClick={() => {
                        setForm((f) => ({
                          ...f,
                          sshKnownHostFingerprint: pendingFingerprint.fingerprint,
                        }));
                        setPendingFingerprint(null);
                      }}
                      className="shrink-0 font-medium text-primary hover:underline"
                    >
                      Confirm & use
                    </button>
                  </div>
                )}
              </div>
              <div className="space-y-1">
                <Label htmlFor="new-ssh-identity">Identity file path (optional)</Label>
                <Input
                  id="new-ssh-identity"
                  value={form.sshIdentityFile}
                  onChange={(e) => setForm((f) => ({ ...f, sshIdentityFile: e.target.value }))}
                  placeholder="~/.ssh/id_ed25519"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="new-ssh-vault">Vault credential (optional)</Label>
                <select
                  id="new-ssh-vault"
                  value={form.vaultSecretId}
                  onChange={(e) => setForm((f) => ({ ...f, vaultSecretId: e.target.value }))}
                  className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-[13px]"
                >
                  <option value="">None (use key file / agent)</option>
                  {vaultItems.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {formError && (
            <div data-testid="target-form-error" className="text-[12px] text-destructive">
              {formError}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setShowCreate(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={createMutation.isPending}>
              {createMutation.isPending ? "Saving..." : "Save target"}
            </Button>
          </div>
        </form>
      )}

      {targetsQuery.isLoading && (
        <div className="px-4 py-4 text-[12.5px] text-muted-foreground">
          Loading execution targets...
        </div>
      )}

      {targetsQuery.isError && (
        <div
          data-testid="execution-targets-error"
          className="px-4 py-4 text-[12.5px] text-destructive"
        >
          Couldn't load execution targets:{" "}
          {targetsQuery.error instanceof Error
            ? targetsQuery.error.message
            : String(targetsQuery.error)}
        </div>
      )}

      {targets.map((target) => {
        const stateMeta = STATE_META[target.state];
        const isEditing = editingId === target.id;
        return (
          <div
            key={target.id}
            data-testid={`execution-target-row-${target.id}`}
            className="px-4 py-3.5"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13.5px] font-medium">{target.name}</span>
                  <span className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    {KIND_LABELS[target.kind]}
                  </span>
                  {target.isBuiltin && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                      Built-in
                    </span>
                  )}
                  <span
                    className={cn(
                      "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                      stateMeta.className,
                    )}
                  >
                    {stateMeta.label}
                  </span>
                </div>
                <div className="mt-1 font-mono text-[11.5px] text-muted-foreground">
                  {target.workspaceRoot}
                  {target.kind === "wsl" && target.wsl && ` · distro=${target.wsl.distro}`}
                  {target.kind === "ssh" &&
                    target.ssh &&
                    ` · ${target.ssh.username}@${target.ssh.host}:${target.ssh.port}`}
                </div>
                {target.lastError && (
                  <div className="mt-1 text-[11.5px] text-destructive">{target.lastError}</div>
                )}
                <CapabilitySummary cap={target.sandboxCapability} />
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid={`test-target-${target.id}`}
                  disabled={testMutation.isPending}
                  onClick={() => testMutation.mutate(target.id)}
                >
                  <RefreshCw className="mr-1 h-3 w-3" />
                  Test
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid={`edit-target-${target.id}`}
                  onClick={() => {
                    setShowCreate(false);
                    setFormError(null);
                    if (isEditing) {
                      setEditingId(null);
                    } else {
                      setForm(formFromTarget(target));
                      setEditingId(target.id);
                    }
                  }}
                >
                  {isEditing ? "Close" : "Edit"}
                </Button>
                {!target.isBuiltin && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid={`delete-target-${target.id}`}
                    disabled={deleteMutation.isPending}
                    onClick={() => deleteMutation.mutate(target.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-destructive" />
                  </Button>
                )}
              </div>
            </div>

            {isEditing && (
              <form
                onSubmit={(e) => handleEditSubmit(e, target)}
                data-testid={`edit-target-form-${target.id}`}
                className="mt-3 space-y-3 rounded-lg border border-border bg-muted/20 p-3"
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  {!target.isBuiltin && (
                    <div className="space-y-1">
                      <Label htmlFor={`edit-name-${target.id}`}>Name</Label>
                      <Input
                        id={`edit-name-${target.id}`}
                        value={form.name}
                        onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                      />
                    </div>
                  )}
                  <div className="space-y-1">
                    <Label htmlFor={`edit-root-${target.id}`}>Workspace root</Label>
                    <Input
                      id={`edit-root-${target.id}`}
                      value={form.workspaceRoot}
                      onChange={(e) => setForm((f) => ({ ...f, workspaceRoot: e.target.value }))}
                    />
                  </div>
                </div>

                {target.kind === "wsl" && (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-1">
                      <Label htmlFor={`edit-wsl-distro-${target.id}`}>Distro</Label>
                      <Input
                        id={`edit-wsl-distro-${target.id}`}
                        value={form.wslDistro}
                        onChange={(e) => setForm((f) => ({ ...f, wslDistro: e.target.value }))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`edit-wsl-user-${target.id}`}>Linux user</Label>
                      <Input
                        id={`edit-wsl-user-${target.id}`}
                        value={form.wslUsername}
                        onChange={(e) => setForm((f) => ({ ...f, wslUsername: e.target.value }))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`edit-wsl-bin-${target.id}`}>Runner binary</Label>
                      <Input
                        id={`edit-wsl-bin-${target.id}`}
                        value={form.wslRunnerBinary}
                        onChange={(e) =>
                          setForm((f) => ({ ...f, wslRunnerBinary: e.target.value }))
                        }
                      />
                    </div>
                  </div>
                )}

                {target.kind === "ssh" && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={`edit-ssh-host-${target.id}`}>Host</Label>
                      <Input
                        id={`edit-ssh-host-${target.id}`}
                        value={form.sshHost}
                        onChange={(e) => setForm((f) => ({ ...f, sshHost: e.target.value }))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`edit-ssh-user-${target.id}`}>Username</Label>
                      <Input
                        id={`edit-ssh-user-${target.id}`}
                        value={form.sshUsername}
                        onChange={(e) => setForm((f) => ({ ...f, sshUsername: e.target.value }))}
                      />
                    </div>
                  </div>
                )}

                {formError && <div className="text-[12px] text-destructive">{formError}</div>}

                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setEditingId(null)}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" size="sm" disabled={updateMutation.isPending}>
                    Save changes
                  </Button>
                </div>
              </form>
            )}
          </div>
        );
      })}
    </SettingsSection>
  );
}
