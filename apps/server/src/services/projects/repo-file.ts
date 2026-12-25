import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readRealFile } from "@agent-rishi/providers";
import { realPathOf } from "../files/path-guard";

/** Far more than a `package.json` or `project.json` holds. */
const MAX_BYTES = 1024 * 1024;

/**
 * A small file of a repository, read at once: whoever wrote the repository chose what it is, so
 * only a plain file inside `root`, never a link, a device or one that would take long. Null for
 * anything else, and for one that isn't there.
 */
export function readRepoFile(root: string, ...path: string[]): string | null {
  try {
    const file = join(root, ...path);
    if (!lstatSync(file).isFile()) return null;
    const [real, base] = [realPathOf(file), realPathOf(root)];
    if (!real || !base || real !== join(base, ...path)) return null;
    return readRealFile(real, MAX_BYTES).toString("utf8");
  } catch {
    return null;
  }
}
