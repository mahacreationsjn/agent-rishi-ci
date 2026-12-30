import type {
  Connection,
  Project,
  RoleTemplateFile,
  TeamCatalogResponse,
  TeamDefinitionFile,
  TeamStep,
} from "@agent-rishi/contracts";
import { conflict, notFound } from "../errors";
import type { ProjectService } from "../projects/project-service";
import { exactModelProblem } from "./exact-model";
import { JOINED_FIELDS } from "./parallel-report";
import type { RoleTemplateCatalog } from "./role-catalog";
import { readTeamFiles } from "./role-files";
import { startProblem } from "./team-start";

export function stepRoles(step: TeamStep): string[] {
  if (step.kind === "role" || step.kind === "parallel_validate") return [step.role];
  if (step.kind === "review_loop") return [step.planner, step.reviewer];
  return [];
}

export class TeamCatalog {
  constructor(
    private readonly home: string,
    private readonly projects: Pick<ProjectService, "get">,
    private readonly roles: RoleTemplateCatalog,
    readonly connections: () => readonly Connection[] = () => [],
  ) {}

  list(projectId: string): TeamCatalogResponse {
    const project = this.projects.get(projectId);
    const home = readTeamFiles(this.home, ["teams"], (file) => ({ source: "home_file", file }));
    const repo = readTeamFiles(project.path, [".agent-rishi", "teams"], (file) => ({
      source: "project_file",
      file,
      projectId,
    }));
    const files = [...home.files, ...repo.files];
    const errors = [...home.errors, ...repo.errors];
    const roles = this.roleMap(projectId, files.length > 0);
    const counts = new Map<string, number>();
    for (const { template } of files) counts.set(template.id, (counts.get(template.id) ?? 0) + 1);
    const teams: TeamCatalogResponse["teams"] = [];
    for (const { origin, template } of files) {
      if (template.id === "planning" || (counts.get(template.id) ?? 0) > 1) {
        errors.push({
          origin,
          message: `Team ID "${template.id}" is reserved or declared more than once`,
        });
        continue;
      }
      teams.push({
        definition: template,
        origin,
        unavailable: this.unavailable(template, roles, project),
      });
    }
    return { teams, errors };
  }

  get(
    projectId: string,
    teamId: string,
  ): { definition: TeamDefinitionFile; roles: RoleTemplateFile[] } {
    const entry = this.list(projectId).teams.find(({ definition }) => definition.id === teamId);
    if (!entry) throw notFound("Team definition not found", "team_definition_not_found");
    const roles = this.roleMap(projectId);
    if (entry.unavailable) throw conflict(entry.unavailable, "team_definition_unavailable");
    return {
      definition: entry.definition,
      roles: [...new Set(entry.definition.steps.flatMap(stepRoles))].flatMap((id) => {
        const role = roles.get(id);
        return role ? [role] : [];
      }),
    };
  }

  private unavailable(
    team: TeamDefinitionFile,
    roles: Map<string, RoleTemplateFile>,
    project: Project,
  ): string | null {
    const used = team.steps.flatMap(stepRoles).flatMap((id) => roles.get(id) ?? []);
    return (
      unavailable(team, roles, project, this.connections()) ??
      startProblem(team, used, project, this.home)
    );
  }

  private roleMap(projectId: string, read = true): Map<string, RoleTemplateFile> {
    if (!read) return new Map();
    return new Map(
      this.roles
        .list(projectId)
        .templates.flatMap((entry) =>
          entry.source === "builtin" ? [] : [[entry.template.id, entry.template]],
        ),
    );
  }
}

/** The first field a step asks an earlier one for that its report doesn't have, in words. */
function missingField(
  step: TeamStep,
  steps: TeamStep[],
  roles: Map<string, RoleTemplateFile>,
): string | null {
  for (const input of "inputs" in step ? step.inputs : []) {
    if (typeof input === "string") continue;
    const base = steps.find(({ id }) => id === input.step);
    if (!base) continue;
    const has: readonly string[] =
      base.kind === "parallel_validate"
        ? JOINED_FIELDS
        : stepRoles(base).flatMap((id) => roles.get(id)?.report.map(({ name }) => name) ?? []);
    const field = input.fields.find((name) => !has.includes(name));
    if (field) {
      return `Step "${step.id}" asks step "${base.id}" for "${field}", which its report doesn't have`;
    }
  }
  return null;
}

function unavailable(
  definition: TeamDefinitionFile,
  roles: Map<string, RoleTemplateFile>,
  project: Project,
  connections: readonly Connection[],
): string | null {
  const previous = new Set<string>();
  for (const step of definition.steps) {
    for (const id of stepRoles(step)) {
      const role = roles.get(id);
      if (!role) return `Role "${id}" needs an unambiguous YAML template`;
      if (role.rights.includes("create-github-issues")) {
        return `Role "${id}" requests GitHub issue rights reserved for the Planning Team`;
      }
      if (
        role.rights.includes("write-code") &&
        (!project.isGitRepo || project.execution.backend !== "local")
      ) {
        return `Role "${id}" needs a local Git worktree`;
      }
      const problem = exactModelProblem(role, connections);
      if (problem) return problem;
      if (role.model.exact && step.kind === "parallel_validate") {
        return `Role "${id}" names one exact model, and step "${step.id}" needs several families`;
      }
      const preference = role.model.preference;
      if (preference?.kind === "different-provider" && !previous.has(preference.from)) {
        return `Role "${id}" must follow the role "${preference.from}"`;
      }
      previous.add(id);
    }
    const missing = missingField(step, definition.steps, roles);
    if (missing) return missing;
    if (
      step.kind === "review_loop" &&
      !roles
        .get(step.reviewer)
        ?.report.some(
          (field) => field.name === step.approveField && field.required && field.type === "boolean",
        )
    )
      return `Step "${step.id}" needs a required boolean reviewer field "${step.approveField}"`;
  }
  return null;
}
