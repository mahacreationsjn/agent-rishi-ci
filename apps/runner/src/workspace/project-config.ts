import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ProjectConfigFile } from "@agent-rishi/contracts";
import { readRealFile } from "@agent-rishi/providers";

export const PROJECT_CONFIG_PATH = ".agent-rishi/project.json";
const MAX_BYTES = 200 * 1024;

const isThere = (dir: string) =>
  lstatSync(join(dir, PROJECT_CONFIG_PATH), { throwIfNoEntry: false }) !== undefined;

/**
 * Read `.agent-rishi/project.json` from a checkout. `null` when the file is missing;
 * `error` is set when it exists but is not valid JSON or fails the schema. The checkout decides what
 * is there, so a link, anything but a plain file and a huge file are refused, and an error never
 * quotes the file: it could be another one.
 */
export async function readProjectConfig(
  dir: string,
): Promise<{ config: ProjectConfigFile | null; error?: string }> {
  const failed = (why: string) => ({ config: null, error: `${PROJECT_CONFIG_PATH}: ${why}` });
  let raw: string;
  try {
    raw = readRealFile(join(realpathSync.native(dir), PROJECT_CONFIG_PATH), MAX_BYTES).toString(
      "utf8",
    );
  } catch (error) {
    if (!isThere(dir)) return { config: null };
    const large = (error as { code?: string }).code === "too_large";
    return failed(large ? `larger than ${MAX_BYTES / 1024} KB` : "not a plain file in the project");
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return failed("not valid JSON");
  }
  const parsed = ProjectConfigFile.safeParse(json);
  return parsed.success ? { config: parsed.data } : failed(parsed.error.message);
}
