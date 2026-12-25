import { readdirSync } from "node:fs";
import path from "node:path";
import { field, listRules, readSettingsFile, UNREADABLE } from "../acp/allow-lists";
import { PROJECT_CONFIG_FILES } from "./project-config";

/** Folders whose files OpenCode loads as code: plugins, and tools of the project's own. */
const CODE_FOLDERS = ["plugin", "plugins", "tool", "tools"];
const CODE = /\.(ts|js|mts|mjs|cts|cjs)$/i;

function codeFiles(cwd: string): string[] {
  return CODE_FOLDERS.flatMap((folder) => {
    try {
      return readdirSync(path.join(cwd, ".opencode", folder))
        .filter((name) => CODE.test(name))
        .map((name) => `.opencode/${folder}/${name}`);
    } catch {
      return [];
    }
  });
}

const hasEntries = (value: unknown): boolean =>
  typeof value === "string" ||
  (value !== null && typeof value === "object" && Object.keys(value).length > 0);

/** What a config file adds that runs or allows something. */
function configParts(cwd: string): string[] {
  return PROJECT_CONFIG_FILES.flatMap((rel) => {
    const file = readSettingsFile(path.join(cwd, rel));
    if (!file.exists) return [];
    if (file.data === undefined) return [`${rel} (${UNREADABLE})`];
    const keys = ["plugin", "plugins", "permission", "tools"].filter((key) =>
      hasEntries(field(file.data, key)),
    );
    return keys.length ? [`${keys.join(", ")} in ${rel}`] : [];
  });
}

/**
 * The warning for what OpenCode loads from the worktree by itself (§11.2), or undefined when there
 * is nothing: plugins and tools are code its server runs next to the session's own secrets, and
 * it reads the project's permission rules. A changed file may have come in with a merge.
 */
export function openCodeProjectNotice(cwd: string): string | undefined {
  const found = [...configParts(cwd), ...codeFiles(cwd)];
  if (!found.length) return undefined;
  return `This worktree has OpenCode plugins, tools or rules of its own: ${listRules(found)}. OpenCode loads them by itself when it starts, so Agent Rishi's approvals never see what they do, at any permission level. Check them: they may have come in with a merged change.`;
}
