import type { OsSandbox, Project } from "@agent-rishi/contracts";
import { osSandboxProblem } from "@agent-rishi/providers";
import { ServiceError } from "../errors";
import { clonesWorkspaces, type RunnerPort } from "../runner-port";
import type { ProjectService } from "./project-service";

/**
 * The sandbox for work of `project` on `runner` (`Project.sandboxAgents`, §11.2), to spread into
 * a runner command or a session's options: empty for a project without it, and in a container,
 * which is one already. The other projects' folders are hidden in it. A runner that doesn't know
 * the option would run the work without a sandbox, so it is refused.
 */
export function agentSandbox(
  projects: Pick<ProjectService, "list" | "remoteRoots">,
  project: Project | null | undefined,
  runner: RunnerPort,
): { sandbox?: OsSandbox } {
  if (!project?.sandboxAgents || runner.remote?.().backend === "docker") return {};
  if (runner.osSandbox?.() !== true) {
    throw new ServiceError(
      409,
      "sandbox_runner_outdated",
      "The runner is too old to run this project's agents in an OS sandbox: restart Agent Rishi to update it",
    );
  }
  // A runner with its own disk has none of these folders. It hides the other projects it finds in
  // the workspace roots there may be on its machine.
  if (clonesWorkspaces(runner)) return { sandbox: { hide: projects.remoteRoots() } };
  const others = projects.list({ includeArchived: true }).filter((p) => p.id !== project.id);
  return { sandbox: { hide: others.map((p) => p.path) } };
}

/** The new value of `Project.sandboxAgents`; turning it on is refused where it can't work. */
export function sandboxChoice(on: boolean, problemOf: () => string | null = osSandboxProblem) {
  const problem = on ? problemOf() : null;
  if (problem) {
    throw new ServiceError(
      409,
      "sandbox_unavailable",
      `Agents can't run in an OS sandbox on this computer. ${problem}.`,
    );
  }
  return on;
}
