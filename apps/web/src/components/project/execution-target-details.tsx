import type { ExecutionTarget, Project } from "@agent-rishi/contracts";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useProjectActions } from "@/lib/project-actions";

/** What a target is set up with: its distro, host or container limits; nothing for Local. */
export function TargetConfigFields({ target }: { target: ExecutionTarget }) {
  const rows: Array<{ label: string; value: string }> = [];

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
      value: `${target.docker.cpus} vCPU · ${target.docker.memoryMb} MB RAM · ${target.docker.diskGb} GB disk`,
    });
  }

  if (rows.length === 0) return null;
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

/**
 * WSL and SSH targets: the project's own workspace root there, in place of the target's. Empty
 * means the target's. Sessions that already run stay where they are.
 */
export function ProjectWorkspaceRoot({
  project,
  target,
}: {
  project: Project;
  target: ExecutionTarget;
}) {
  const { setExecutionTarget } = useProjectActions();
  const saved = project.execution.workspaceRootOverride ?? "";
  const [value, setValue] = useState(saved);
  const [saving, setSaving] = useState(false);
  const id = useId();
  if (target.kind !== "wsl" && target.kind !== "ssh") return null;
  const next = value.trim();

  const save = async () => {
    setSaving(true);
    if (await setExecutionTarget(project, target, next || null)) setValue(next);
    setSaving(false);
  };

  return (
    <form
      className="space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label htmlFor={id} className="text-[12px] text-muted-foreground">
        Workspace root
      </label>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          value={value}
          placeholder={target.workspaceRoot}
          onChange={(e) => setValue(e.target.value)}
          className="h-8 font-mono text-[12px]"
        />
        <Button type="submit" variant="outline" size="sm" disabled={saving || next === saved}>
          Save
        </Button>
      </div>
      <p className="text-[11.5px] text-muted-foreground">
        Folder on the target for this project's clones. Leave it empty to use the target's. Applies
        to new sessions.
      </p>
    </form>
  );
}
