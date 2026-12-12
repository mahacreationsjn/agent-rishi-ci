import {
  type ExecutionTarget,
  type ExecutionTargetKind,
  type ExecutionTargetState,
  isActiveSession,
  type NetworkIsolationCapability,
  type ProcessIsolationCapability,
  type Project,
  type RuntimeSandboxCapability,
  type WorkspaceIsolationLevel,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { Segmented, SettingRow, SettingsSection } from "@/components/settings/settings-ui";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";
import { useProjectActions } from "@/lib/project-actions";
import { useSnapshotData } from "@/lib/queries";
import { cn } from "@/lib/utils";

const KIND_LABELS: Record<ExecutionTargetKind, string> = {
  local: "Local",
  docker: "Docker",
  wsl: "WSL",
  ssh: "SSH",
};

const TARGET_STATE_META: Record<ExecutionTargetState, { label: string; badgeClass: string }> = {
  ready: {
    label: "Ready",
    badgeClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  degraded: {
    label: "Degraded",
    badgeClass: "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
  },
  unreachable: {
    label: "Unreachable",
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
  },
  misconfigured: {
    label: "Misconfigured",
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
  },
  unsupported: {
    label: "Unsupported",
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
  },
};

const FILESYSTEM_LABELS: Record<WorkspaceIsolationLevel, string> = {
  container_isolation: "Container isolation",
  os_sandbox: "OS sandbox",
  user_acl: "User ACL",
  app_guard_only: "App guard only (not OS isolation)",
  unsupported: "Unsupported",
};

const NETWORK_LABELS: Record<NetworkIsolationCapability["mode"], string> = {
  isolated: "Isolated",
  restricted: "Restricted",
  unrestricted: "Unrestricted",
  unsupported: "Unsupported",
};

const PROCESS_LABELS: Record<ProcessIsolationCapability["level"], string> = {
  pid_namespace: "PID namespace",
  container_pid: "Container PID",
  shared_host: "Shared host",
  unsupported: "Unsupported",
};

function capabilityBadgeTone(status?: "supported" | "degraded" | "unsupported" | null): string {
  if (status === "supported") {
    return "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
  }
  if (status === "degraded") {
    return "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400";
  }
  if (status === "unsupported") {
    return "border-destructive/30 bg-destructive/10 text-destructive";
  }
  return "border-border bg-muted/50 text-muted-foreground";
}

function resolveCurrentTarget(
  project: Project,
  targets: ExecutionTarget[],
): {
  assignedTargetId: string;
  assignedKind: ExecutionTargetKind;
  selectedTarget: ExecutionTarget | undefined;
  missingAssignedTarget: boolean;
} {
  const assignedKind: ExecutionTargetKind = project.execution?.backend ?? "local";
  const assignedTargetId = project.execution?.targetId ?? assignedKind;
  const selectedTarget =
    targets.find((t) => t.id === assignedTargetId) ??
    (project.execution?.targetId ? undefined : targets.find((t) => t.kind === assignedKind));

  return {
    assignedTargetId,
    assignedKind,
    selectedTarget,
    missingAssignedTarget: Boolean(targets.length > 0 && !selectedTarget),
  };
}

function TargetConfigFields({
  target,
  workspaceRootOverride,
}: {
  target: ExecutionTarget;
  workspaceRootOverride?: string | null;
}) {
  const rows: Array<{ label: string; value: string }> = [
    {
      label: "Workspace root",
      value: workspaceRootOverride || target.workspaceRoot,
    },
  ];

  if (target.kind === "wsl" && target.wsl) {
    rows.push({ label: "WSL distro", value: target.wsl.distro });
    if (target.wsl.username) {
      rows.push({ label: "Linux user", value: target.wsl.username });
    }
    rows.push({ label: "Runner binary", value: target.wsl.runnerBinary });
  } else if (target.kind === "ssh" && target.ssh) {
    rows.push({
      label: "SSH host",
      value: `${target.ssh.username}@${target.ssh.host}:${target.ssh.port}`,
    });
    rows.push({
      label: "Host key fingerprint",
      value: target.ssh.knownHostFingerprint ?? "Not verified",
    });
    rows.push({ label: "Runner binary", value: target.ssh.runnerBinary });
  } else if (target.kind === "docker" && target.docker) {
    rows.push({ label: "Image", value: target.docker.image ?? "Default sandbox image" });
    rows.push({
      label: "Resources",
      value: `${target.docker.cpus} vCPU · ${target.docker.memoryMb} MB RAM`,
    });
  }

  return (
    <div
      data-testid="target-config-fields"
      className="grid gap-2 rounded-lg border border-border/70 bg-muted/20 p-3 text-[12px] sm:grid-cols-2"
    >
      {rows.map((row) => (
        <div key={row.label} className="min-w-0">
          <div className="text-[11px] text-muted-foreground">{row.label}</div>
          <div className="truncate font-mono text-foreground">{row.value}</div>
        </div>
      ))}
    </div>
  );
}

function CapabilityIndicators({ capability }: { capability: RuntimeSandboxCapability | null }) {
  const fsStatus = capability
    ? capability.isolationLevel === "app_guard_only" && capability.status === "supported"
      ? "degraded"
      : capability.status
    : null;

  const fsValue = capability ? FILESYSTEM_LABELS[capability.isolationLevel] : "Not probed yet";
  const netValue = capability?.network ? NETWORK_LABELS[capability.network.mode] : "Not probed yet";
  const procValue = capability?.process
    ? PROCESS_LABELS[capability.process.level]
    : "Not probed yet";

  return (
    <div className="space-y-2" data-testid="capability-indicators">
      <div className="text-[12px] font-medium text-foreground">Runtime isolation capabilities</div>
      <div className="grid gap-2 sm:grid-cols-3">
        <div
          data-testid="capability-filesystem"
          className={cn("rounded-lg border px-3 py-2 text-[12px]", capabilityBadgeTone(fsStatus))}
        >
          <div className="text-[11px] opacity-80">Filesystem Isolation</div>
          <div className="mt-0.5 font-medium">{fsValue}</div>
          {capability?.mechanism && (
            <div className="mt-0.5 truncate font-mono text-[11px] opacity-80">
              {capability.mechanism}
            </div>
          )}
        </div>

        <div
          data-testid="capability-network"
          className={cn(
            "rounded-lg border px-3 py-2 text-[12px]",
            capabilityBadgeTone(capability?.network?.status ?? null),
          )}
        >
          <div className="text-[11px] opacity-80">Network Isolation</div>
          <div className="mt-0.5 font-medium">{netValue}</div>
          {capability?.network?.mechanism && (
            <div className="mt-0.5 truncate font-mono text-[11px] opacity-80">
              {capability.network.mechanism}
            </div>
          )}
        </div>

        <div
          data-testid="capability-process"
          className={cn(
            "rounded-lg border px-3 py-2 text-[12px]",
            capabilityBadgeTone(capability?.process?.status ?? null),
          )}
        >
          <div className="text-[11px] opacity-80">Process Isolation</div>
          <div className="mt-0.5 font-medium">{procValue}</div>
          {capability?.process?.mechanism && (
            <div className="mt-0.5 truncate font-mono text-[11px] opacity-80">
              {capability.process.mechanism}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function TargetWarnings({
  target,
  dockerUnavailableReason,
  dockerFix,
}: {
  target: ExecutionTarget;
  dockerUnavailableReason?: string | null;
  dockerFix?: string | null;
}) {
  const warnings: Array<{
    id: string;
    tone: "amber" | "destructive";
    title: string;
    body: string;
  }> = [];
  const cap = target.sandboxCapability;
  const effectiveIsolation = cap?.isolationLevel ?? target.isolationLevel;

  if (target.state === "unreachable" || target.state === "misconfigured") {
    warnings.push({
      id: "disconnected",
      tone: "destructive",
      title: target.state === "unreachable" ? "Target unreachable" : "Target misconfigured",
      body:
        target.lastError ??
        "The server could not reach this execution target. Run Check capabilities after resolving connectivity.",
    });
  }

  if (
    target.state === "unsupported" ||
    cap?.status === "unsupported" ||
    effectiveIsolation === "unsupported"
  ) {
    warnings.push({
      id: "unsupported",
      tone: "destructive",
      title: "Runtime sandbox unsupported",
      body:
        cap?.reason ??
        target.lastError ??
        "Runtime sandbox capability detection failed; strict workspace isolation cannot be guaranteed.",
    });
  } else if (effectiveIsolation === "app_guard_only") {
    warnings.push({
      id: "app-guard-only",
      tone: "amber",
      title: "Application-level guard only (not OS isolation)",
      body: "Path checks apply to fs, git, and pty APIs only. Shell or terminal commands can still access paths outside the project workspace.",
    });
  } else if (target.state === "degraded" || cap?.status === "degraded") {
    warnings.push({
      id: "degraded",
      tone: "amber",
      title: "Degraded isolation",
      body:
        cap?.reason ??
        target.lastError ??
        "One or more isolation mechanisms are degraded on this target.",
    });
  }

  if (target.kind === "docker" && dockerUnavailableReason) {
    warnings.push({
      id: "docker-unavailable",
      tone: "amber",
      title: "Docker unavailable for this project",
      body: dockerFix ? `${dockerUnavailableReason} (${dockerFix})` : dockerUnavailableReason,
    });
  }

  const allLimitations = [
    ...(cap?.limitations ?? []),
    ...(cap?.network?.limitations ?? []),
    ...(cap?.process?.limitations ?? []),
  ];

  if (warnings.length === 0 && allLimitations.length === 0) return null;

  return (
    <div className="space-y-2" data-testid="target-warnings">
      {warnings.map((w) => (
        <div
          key={w.id}
          data-testid={`warning-${w.id}`}
          className={cn(
            "rounded-lg border px-3 py-2 text-[12px]",
            w.tone === "destructive"
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
          )}
        >
          <div className="font-medium">{w.title}</div>
          <div className="mt-0.5 opacity-90">{w.body}</div>
        </div>
      ))}
      {allLimitations.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
          {allLimitations.map((lim) => (
            <li key={lim}>{lim}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Project page > Settings: select where the project's new agent sessions run
 * (`Local`, `Docker`, `WSL`, or `SSH` execution targets) and inspect server-probed
 * Filesystem, Network, and Process isolation capabilities.
 */
export function ProjectExecution({ project }: { project: Project }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const { setExecutionTarget } = useProjectActions();

  const activeSessions = useSnapshotData(
    (s) => s.sessions.filter((sess) => sess.projectId === project.id && isActiveSession(sess)),
    [],
  );

  const targetsQuery = useQuery({
    queryKey: ["execution", "targets"],
    queryFn: () => client.executionTargets(),
    retry: false,
    staleTime: 30_000,
  });

  const backendsQuery = useQuery({
    queryKey: ["execution", "backends", project.id, project.kind],
    queryFn: () => client.executionBackends({ projectId: project.id }),
    retry: false,
    staleTime: 30_000,
  });

  const testMutation = useMutation({
    mutationFn: (targetId: string) => client.testExecutionTarget(targetId),
    onSuccess: (result) => {
      queryClient.setQueryData(
        ["execution", "targets"],
        (prev: { targets: ExecutionTarget[] } | undefined) =>
          prev
            ? {
                targets: prev.targets.map((t) => (t.id === result.target.id ? result.target : t)),
              }
            : { targets: [result.target] },
      );
    },
  });

  const targets = targetsQuery.data?.targets ?? [];
  const dockerBackend = backendsQuery.data?.backends.find((b) => b.backend === "docker");
  const dockerBlocked = Boolean(dockerBackend && !dockerBackend.available);

  const { assignedTargetId, assignedKind, selectedTarget, missingAssignedTarget } =
    resolveCurrentTarget(project, targets);

  const kinds: ExecutionTargetKind[] = ["local", "docker", "wsl", "ssh"];
  const kindOptions = kinds.map((kind) => {
    const matching = targets.filter((t) => t.kind === kind);
    const hasConfigured = matching.length > 0;
    const disabledByDocker = kind === "docker" && dockerBlocked;
    const disabled =
      (targets.length > 0 && !hasConfigured && kind !== assignedKind) || disabledByDocker;

    return {
      value: kind,
      label: kind === "docker" ? "Docker (Experimental)" : KIND_LABELS[kind],
      title: kind === "docker" && dockerBlocked ? (dockerBackend?.reason ?? undefined) : undefined,
      disabled,
    };
  });

  const targetsForKind = targets.filter((t) => t.kind === assignedKind);

  const handleKindChange = (kind: ExecutionTargetKind) => {
    if (kind === assignedKind && selectedTarget) return;
    const candidate = targets.find((t) => t.kind === kind);
    if (!candidate) return;
    void setExecutionTarget(project, candidate);
  };

  const handleTargetChange = (targetId: string) => {
    const candidate = targets.find((t) => t.id === targetId);
    if (!candidate || candidate.id === selectedTarget?.id) return;
    void setExecutionTarget(project, candidate);
  };

  return (
    <SettingsSection
      title="Execution"
      description="Where new agent sessions for this project run and what isolation the target provides."
    >
      <SettingRow
        label="Execution target"
        help={
          <>
            Choose whether new sessions run on this machine, in Docker, in WSL2, or on a remote SSH
            runner. Capabilities are probed by the server.
          </>
        }
        stacked
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Segmented<ExecutionTargetKind>
              value={assignedKind}
              onChange={handleKindChange}
              options={kindOptions}
            />

            {selectedTarget && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="check-capabilities-btn"
                disabled={testMutation.isPending}
                onClick={() => testMutation.mutate(selectedTarget.id)}
              >
                <RefreshCw
                  className={cn("mr-1.5 h-3.5 w-3.5", testMutation.isPending && "animate-spin")}
                />
                {testMutation.isPending ? "Checking..." : "Check capabilities"}
              </Button>
            )}
          </div>

          {targetsForKind.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <label
                htmlFor="execution-target-select"
                className="text-[12px] text-muted-foreground"
              >
                Target instance
              </label>
              <select
                id="execution-target-select"
                aria-label="Target instance"
                data-testid="execution-target-select"
                value={selectedTarget?.id ?? ""}
                onChange={(e) => handleTargetChange(e.target.value)}
                className="h-8 rounded-md border border-border bg-background px-2.5 text-[12px] text-foreground"
              >
                {missingAssignedTarget && (
                  <option value="" disabled>
                    Missing target ({assignedTargetId})
                  </option>
                )}
                {targetsForKind.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({TARGET_STATE_META[t.state].label})
                  </option>
                ))}
              </select>

              {selectedTarget && (
                <span
                  data-testid="target-health-badge"
                  className={cn(
                    "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium",
                    TARGET_STATE_META[selectedTarget.state].badgeClass,
                  )}
                >
                  {TARGET_STATE_META[selectedTarget.state].label}
                </span>
              )}

              {selectedTarget?.lastCheckedAt && (
                <span className="text-[11px] text-muted-foreground">
                  Last checked: {new Date(selectedTarget.lastCheckedAt).toLocaleString()}
                </span>
              )}
            </div>
          )}

          {targetsQuery.isLoading && (
            <div className="text-[12px] text-muted-foreground" data-testid="targets-loading">
              Loading execution targets...
            </div>
          )}

          {targetsQuery.isError && (
            <div
              data-testid="targets-error"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
            >
              Couldn't load execution targets:{" "}
              {targetsQuery.error instanceof Error
                ? targetsQuery.error.message
                : String(targetsQuery.error)}
            </div>
          )}

          {testMutation.isError && (
            <div
              data-testid="test-target-error"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
            >
              Capability check failed:{" "}
              {testMutation.error instanceof Error
                ? testMutation.error.message
                : String(testMutation.error)}
            </div>
          )}

          {missingAssignedTarget && (
            <div
              data-testid="missing-target-warning"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
            >
              Assigned target <span className="font-mono">{assignedTargetId}</span> is no longer
              available. Select another target to restore execution for new sessions.
            </div>
          )}

          {activeSessions.length > 0 && (
            <div
              data-testid="active-sessions-warning"
              className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700 dark:text-amber-300"
            >
              {activeSessions.length} active session{activeSessions.length === 1 ? "" : "s"}{" "}
              currently running. Changing the execution target applies only to new sessions; running
              sessions stay on their current runner.
            </div>
          )}

          {dockerBlocked && dockerBackend?.reason && assignedKind !== "docker" && (
            <p
              className="text-[11.5px] text-muted-foreground"
              data-testid="docker-unavailable-note"
            >
              Docker unavailable: {dockerBackend.reason}
              {dockerBackend.fix && <span className="block">{dockerBackend.fix}</span>}
            </p>
          )}

          {selectedTarget && (
            <div className="space-y-3 pt-1">
              <TargetConfigFields
                target={selectedTarget}
                workspaceRootOverride={project.execution?.workspaceRootOverride}
              />
              <CapabilityIndicators capability={selectedTarget.sandboxCapability} />
              <TargetWarnings
                target={selectedTarget}
                dockerUnavailableReason={dockerBlocked ? dockerBackend?.reason : null}
                dockerFix={dockerBlocked ? dockerBackend?.fix : null}
              />
            </div>
          )}
        </div>
      </SettingRow>
    </SettingsSection>
  );
}
