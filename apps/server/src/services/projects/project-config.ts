import { ProjectConfigFile } from "@agent-rishi/contracts";
import { readRepoFile } from "./repo-file";

/**
 * The repository's `.agent-rishi/project.json` (§9) read from the project root, or null when it is
 * missing or invalid. Small and read on demand (new sessions), so edits apply right away.
 */
export function readProjectConfig(projectPath: string): ProjectConfigFile | null {
  const text = readRepoFile(projectPath, ".agent-rishi", "project.json");
  if (text === null) return null;
  try {
    const parsed = ProjectConfigFile.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The provider new sessions in a project default to: the project's own setting, else the
 * repository's `.agent-rishi/project.json` `defaultProvider`, else null (role default / auto).
 */
export function projectDefaultProvider(project: {
  defaultProvider: string | null;
  path: string;
}): string | null {
  return project.defaultProvider ?? readProjectConfig(project.path)?.defaultProvider ?? null;
}
