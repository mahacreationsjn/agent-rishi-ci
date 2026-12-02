import {
  type LocalOwner,
  personal,
  type RoleTemplateCatalogResponse,
  type RoleTemplateEntry,
} from "@agent-rishi/contracts";
import type { ProjectService } from "../projects/project-service";
import { readRoleFiles } from "./role-files";

type BuiltIn = Extract<RoleTemplateEntry, { source: "builtin" }>;

const BUILT_INS: Omit<BuiltIn, "owner" | "scope" | "source">[] = [
  { id: "orchestrator", name: "Orchestrator", runtimeRole: "orchestrator" },
  { id: "pm", name: "Project manager", runtimeRole: "pm" },
  { id: "agent", name: "Agent", runtimeRole: "agent" },
  { id: "factory-builder", name: "Factory builder", runtimeRole: "agent", factoryRole: "builder" },
  {
    id: "factory-reviewer",
    name: "Factory reviewer",
    runtimeRole: "agent",
    factoryRole: "reviewer",
  },
  {
    id: "factory-integrator",
    name: "Factory integrator",
    runtimeRole: "agent",
    factoryRole: "integrator",
  },
  { id: "factory-revert", name: "Factory revert", runtimeRole: "agent", factoryRole: "revert" },
  { id: "factory-scout", name: "Factory scout", runtimeRole: "agent", factoryRole: "scout" },
  { id: "factory-lens", name: "Factory lens", runtimeRole: "agent", factoryRole: "lens" },
];

const RESERVED = new Set(BUILT_INS.map((entry) => entry.id));

/** File-backed catalog (§9.1). Ownership comes from the local install, never from YAML. */
export class RoleTemplateCatalog {
  constructor(
    private readonly home: string,
    private readonly owner: LocalOwner,
    private readonly projects: Pick<ProjectService, "get">,
  ) {}

  list(projectId?: string): RoleTemplateCatalogResponse {
    const project = projectId ? this.projects.get(projectId) : undefined;
    const home = readRoleFiles(this.home, ["teams"], (file) => ({ source: "home_file", file }));
    const repo = project
      ? readRoleFiles(project.path, [".agent-rishi", "teams"], (file) => ({
          source: "project_file",
          file,
          projectId: project.id,
        }))
      : undefined;
    const files = [...home.files, ...(repo?.files ?? [])];
    const errors = [...home.errors, ...(repo?.errors ?? [])];
    const counts = new Map<string, number>();
    for (const { template } of files) counts.set(template.id, (counts.get(template.id) ?? 0) + 1);
    const ownership = personal(this.owner);
    const templates: RoleTemplateEntry[] = BUILT_INS.map((role) => ({
      ...ownership,
      source: "builtin",
      ...role,
    }));
    for (const { origin, template } of files) {
      if (RESERVED.has(template.id)) {
        errors.push({ origin, message: `Role ID "${template.id}" belongs to a built-in role` });
      } else if ((counts.get(template.id) ?? 0) > 1) {
        errors.push({
          origin,
          message: `Role ID "${template.id}" is declared in more than one file`,
        });
      } else {
        templates.push({ ...ownership, ...origin, template });
      }
    }
    return { templates, errors };
  }
}
