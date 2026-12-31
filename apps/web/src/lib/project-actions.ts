import type {
  ExecutionTarget,
  Project,
  ProjectExecutionBackend,
  Snapshot,
} from "@agent-rishi/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { toast } from "sonner";
import { useClient } from "./api";
import { moveWithinGroup, restoreOrder, withOrder, withPinned } from "./project-order";
import { snapshotKey } from "./queries";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A project's own defaults for new sessions (#261); see `setSessionDefaults`. */
export type ProjectSessionDefaults =
  | Pick<Project, "defaultProvider" | "defaultModel" | "defaultEffort">
  | Pick<Project, "autonomy">;

/**
 * Pin, unpin, reorder and archive projects (§13), set their defaults for new sessions, and turn
 * `CI=true` in their agent sessions on or off (§4.2). Other than archiving, changes apply to the snapshot at once and
 * are rolled back with a toast if the server rejects them; the server's event then confirms them.
 */
export function useProjectActions() {
  const client = useClient();
  const queryClient = useQueryClient();

  return useMemo(() => {
    const projects = () => queryClient.getQueryData<Snapshot>(snapshotKey)?.projects ?? [];
    const setProjects = (change: (list: Project[]) => Project[]) =>
      queryClient.setQueryData<Snapshot>(snapshotKey, (s) =>
        s ? { ...s, projects: change(s.projects) } : s,
      );

    async function optimistic(
      change: (list: Project[]) => Project[],
      save: () => Promise<unknown>,
      failure: string,
    ): Promise<boolean> {
      const before = projects();
      setProjects(change);
      try {
        await save();
        return true;
      } catch (error) {
        setProjects((list) => restoreOrder(list, before));
        toast.error(failure, { description: message(error) });
        return false;
      }
    }

    const reorder = (projectIds: string[]) =>
      optimistic(
        (list) => withOrder(list, projectIds),
        () => client.reorderProjects(projectIds),
        "Couldn't save the project order",
      );

    return {
      setPinned: (project: Project, pinned: boolean) =>
        optimistic(
          (list) => withPinned(list, project.id, pinned),
          () => client.updateProject(project.id, { pinned }),
          pinned ? `Couldn't pin ${project.name}` : `Couldn't unpin ${project.name}`,
        ),
      /**
       * The project's defaults for new sessions: provider, model and effort (set together, since
       * a model id belongs to its provider) and permissions. Null falls back to Settings.
       */
      setSessionDefaults: async (project: Project, patch: ProjectSessionDefaults) => {
        const set = (
          value: Partial<
            Pick<Project, "defaultProvider" | "defaultModel" | "defaultEffort" | "autonomy">
          >,
        ) => setProjects((list) => list.map((p) => (p.id === project.id ? { ...p, ...value } : p)));
        set(patch);
        try {
          await client.updateProject(project.id, patch);
          return true;
        } catch (error) {
          const { defaultProvider, defaultModel, defaultEffort, autonomy } = project;
          set({ defaultProvider, defaultModel, defaultEffort, autonomy });
          toast.error(`Couldn't change ${project.name}'s session defaults`, {
            description: message(error),
          });
          return false;
        }
      },
      setAgentCiEnv: async (project: Project, agentCiEnv: boolean) => {
        const set = (value: boolean) =>
          setProjects((list) =>
            list.map((p) => (p.id === project.id ? { ...p, agentCiEnv: value } : p)),
          );
        set(agentCiEnv);
        try {
          await client.updateProject(project.id, { agentCiEnv });
          return true;
        } catch (error) {
          set(project.agentCiEnv);
          toast.error(`Couldn't change ${project.name}'s agent environment`, {
            description: message(error),
          });
          return false;
        }
      },
      /** Run the project's agents in an OS sandbox; refused with a toast where there is none. */
      setSandboxAgents: async (project: Project, sandboxAgents: boolean) => {
        const set = (value: boolean) =>
          setProjects((list) =>
            list.map((p) => (p.id === project.id ? { ...p, sandboxAgents: value } : p)),
          );
        set(sandboxAgents);
        try {
          await client.updateProject(project.id, { sandboxAgents });
          return true;
        } catch (error) {
          set(project.sandboxAgents);
          toast.error(`Couldn't change ${project.name}'s agent sandbox`, {
            description: message(error),
          });
          return false;
        }
      },
      /** Toggle keeping the project's default branch folders up to date via fast-forward only. */
      setKeepDefaultBranchUpdated: async (project: Project, keepDefaultBranchUpdated: boolean) => {
        const set = (value: boolean) =>
          setProjects((list) =>
            list.map((p) => (p.id === project.id ? { ...p, keepDefaultBranchUpdated: value } : p)),
          );
        set(keepDefaultBranchUpdated);
        try {
          await client.updateProject(project.id, { keepDefaultBranchUpdated });
          return true;
        } catch (error) {
          set(project.keepDefaultBranchUpdated);
          toast.error(`Couldn't change ${project.name}'s default branch sync`, {
            description: message(error),
          });
          return false;
        }
      },
      /** Where the project's new agent sessions run (`Project.execution`); refused with a toast. */
      setExecutionBackend: async (project: Project, backend: ProjectExecutionBackend) => {
        const set = (value: ProjectExecutionBackend) =>
          setProjects((list) =>
            list.map((p) => (p.id === project.id ? { ...p, execution: { backend: value } } : p)),
          );
        set(backend);
        try {
          await client.updateProject(project.id, { execution: { backend } });
          return true;
        } catch (error) {
          set(project.execution?.backend === "docker" ? "docker" : "local");
          toast.error(`Couldn't change where ${project.name}'s sessions run`, {
            description: message(error),
          });
          return false;
        }
      },
      /**
       * Assign a project's authoritative execution target (`targetId` + derived `backend`), and
       * with `workspaceRoot` its own workspace root there (null: the target's).
       * Rolls back to the previous execution settings and shows a toast if the server rejects it.
       */
      setExecutionTarget: async (
        project: Project,
        target: ExecutionTarget,
        workspaceRoot?: string | null,
      ) => {
        const previous = project.execution;
        const nextExecution = {
          ...(previous ?? {}),
          targetId: target.id,
          backend: target.kind,
        };
        const setExecution = (execution: Project["execution"]) =>
          setProjects((list) => list.map((p) => (p.id === project.id ? { ...p, execution } : p)));
        setExecution(nextExecution);
        try {
          const updated = await client.updateProject(project.id, {
            execution: {
              targetId: target.id,
              backend: target.kind,
              ...(workspaceRoot === undefined ? {} : { workspaceRootOverride: workspaceRoot }),
            },
          });
          setProjects((list) => list.map((p) => (p.id === project.id ? updated : p)));
          return true;
        } catch (error) {
          setExecution(previous);
          toast.error(`Couldn't change where ${project.name}'s sessions run`, {
            description: message(error),
          });
          return false;
        }
      },
      /**
       * Archive a project: it leaves the list here once the server has archived it (the
       * `project.archived` event says the same). Adding its folder again restores it.
       */
      archive: async (project: Project) => {
        try {
          await client.archiveProject(project.id);
        } catch (error) {
          toast.error(`Couldn't archive ${project.name}`, { description: message(error) });
          return false;
        }
        setProjects((list) => list.filter((p) => p.id !== project.id));
        toast.success(`${project.name} archived`, {
          description: "Add its folder again to bring it back.",
        });
        return true;
      },
      reorder,
      /** Move a project to position `to` within its group (pinned or not). */
      moveTo: async (projectId: string, to: number) => {
        const ids = moveWithinGroup(projects(), projectId, to);
        return ids ? reorder(ids) : false;
      },
    };
  }, [client, queryClient]);
}
