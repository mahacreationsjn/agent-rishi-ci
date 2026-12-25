import { accessSync, constants, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Protected } from "./homes";

const there = (target: string) => lstatSync(target, { throwIfNoEntry: false }) !== undefined;

function canWrite(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Put something in the place of each protected file and folder that isn't there: a missing one
 * can't be kept read-only, and the sandbox could make it. Throws where that fails and the sandbox
 * could still do it.
 */
export function holdProtected(entries: readonly Protected[]): void {
  for (const entry of entries) {
    if (there(entry.path)) continue;
    try {
      if (entry.text === undefined) mkdirSync(entry.path, { recursive: true, mode: 0o700 });
      else writeFileSync(entry.path, entry.text, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (there(entry.path) || !canWrite(path.dirname(entry.path))) continue;
      throw new Error(`The agent sandbox can't protect ${entry.path}: ${(error as Error).message}`);
    }
  }
}

/**
 * Refuse protected paths that are symlinks. Only what a link points at can be kept read-only, so
 * the sandbox could put a file of its own in the link's place.
 */
export function refuseLinks(paths: readonly string[]): void {
  const link = paths.find((target) =>
    lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink(),
  );
  if (!link) return;
  throw new Error(
    `${link} is a symlink, which the agent sandbox can't protect: an agent could replace it. Put the file or folder itself there, or turn the sandbox off for the project in Settings.`,
  );
}
