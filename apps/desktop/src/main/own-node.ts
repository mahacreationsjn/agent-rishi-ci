import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * The Node.js in the app's `Contents/Resources` on macOS (`scripts/own-node.mjs`), or undefined
 * where the app's own binary acts as Node.js. macOS lets the app's binary read the keychain items
 * the app saved without asking, so there it must never run a script someone else names: the
 * `runAsNode` fuse is off, the server runs in one of Electron's utility processes, and everything
 * else on this Node.js, which the keychain doesn't know.
 */
export function ownNode(
  resources: string | undefined = (process as { resourcesPath?: string }).resourcesPath,
): string | undefined {
  const file = resources && join(resources, "node", "node");
  return file && existsSync(file) ? file : undefined;
}
