import {
  type ExecutionTarget,
  type ExecutionTargetKind,
  targetRunsSessions,
} from "@agent-rishi/contracts";

/** What a target is set up with: its workspace root, and its distro, host or container limits. */
export function TargetConfigFields({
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

/** Says where sessions really run when the project is set to a target that can't host them yet. */
export function TargetNotRunningNotice({ kind }: { kind: ExecutionTargetKind }) {
  if (targetRunsSessions(kind)) return null;
  return (
    <div
      data-testid="target-not-running-notice"
      className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700 dark:text-amber-300"
    >
      <div className="font-medium">Sessions run on this machine, not in this target</div>
      <div className="mt-0.5 opacity-90">
        Agent Rishi can't start sessions in {kind === "wsl" ? "WSL" : "SSH"} targets yet, so this
        project's sessions run as if it were set to Local, without the isolation shown below.
      </div>
    </div>
  );
}
