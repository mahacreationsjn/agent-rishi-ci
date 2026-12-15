import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useProjectActions } from "@/lib/project-actions";
import { useSnapshot } from "@/lib/queries";
import { SettingRow, SettingsSection } from "./settings-ui";

/**
 * Settings > General: per project, whether its agents run in an OS sandbox (§11.2,
 * `Project.sandboxAgents`). Off by default; the server refuses it where there is none.
 */
export function AgentSandboxSettings() {
  // Undefined until the snapshot loads, so "Add a project" never shows before it has (#400).
  const projects = useSnapshot().data?.projects;
  const { setSandboxAgents } = useProjectActions();
  return (
    <SettingsSection
      title="Agent sandbox"
      description="Run a project's agents, checks and setup commands in an OS sandbox (Linux and WSL, with Bubblewrap). They can then write only their own folder, the temp folder and package caches, and can't see your other projects, other agents' sign-ins or cloud credentials. They keep the network and can still read the rest of your files, SSH keys and the GitHub sign-in included, since pushing needs them. Docker, databases on a local socket, commit signing and Windows programs don't work inside. Antigravity can't run in it. Applies to sessions opened after the change; your terminals stay outside."
    >
      {projects === undefined ? (
        <div className="px-4 py-3.5" role="status" aria-label="Loading projects">
          <Skeleton className="h-4 w-1/3" />
        </div>
      ) : projects.length === 0 ? (
        <p className="px-4 py-3.5 text-2xs text-muted-foreground">
          Add a project to choose this per project.
        </p>
      ) : (
        projects.map((project) => (
          <SettingRow
            key={project.id}
            label={project.name}
            help={
              project.sandboxAgents
                ? "Agents run in the OS sandbox, or not at all."
                : "Agents run as your user, held back by Agent Rishi's approvals."
            }
          >
            <Switch
              aria-label={`Run ${project.name}'s agents in an OS sandbox`}
              checked={project.sandboxAgents}
              onCheckedChange={(on) => void setSandboxAgents(project, on)}
            />
          </SettingRow>
        ))
      )}
    </SettingsSection>
  );
}
