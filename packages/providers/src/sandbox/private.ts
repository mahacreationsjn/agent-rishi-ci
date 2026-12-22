import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** The file in a kept folder that names what it was made for. */
const OWNER = "owner";

const gone = (target: string) => {
  try {
    readdirSync(target);
    return false;
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT";
  }
};

/** Remove the folders whose owner no longer exists. */
function prune(root: string): void {
  for (const name of readdirSync(root)) {
    const dir = path.join(root, name);
    try {
      if (gone(readFileSync(path.join(dir, OWNER), "utf8"))) {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // Being made by another process, or not removable now: the next start looks again.
    }
  }
}

/**
 * A folder in Agent Rishi's data folder that a sandbox sees in place of one of the user's: its
 * temp folder or a package cache (§11.2). `owner` is the folder it is kept for, and it goes once
 * that is gone. What the sandbox writes there, nothing outside a sandbox runs or reads.
 */
export function privateFolders(
  agentRishiHome: string,
  kind: "tmp" | "cache",
  owner: string,
): (shownAt: string) => string {
  const root = path.join(agentRishiHome, "sandbox", kind);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  prune(root);
  const dir = path.join(root, createHash("sha256").update(owner).digest("hex").slice(0, 16));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, OWNER), owner, { mode: 0o600 });
  return (shownAt) => {
    const folder = path.join(dir, encodeURIComponent(shownAt));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return folder;
  };
}
